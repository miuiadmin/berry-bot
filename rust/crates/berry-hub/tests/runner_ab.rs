//! P12 Agent Runtime A/B dual-generation cutover over the real hub WebSocket.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};

async fn hello_ab(
    hub: &Hub,
    machine_id: &str,
    slot: &str,
    generation: u64,
    role: &str,
    gateway_routes: bool,
) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "0.2.87",
                "capabilities": {"gatewayRoutes": gateway_routes, "acceptedReceipt": true},
                "slot": slot,
                "generation": generation,
                "role": role
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", Duration::from_secs(5))
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

async fn ack_result(ws: &mut Ws, frame: &Value, result: Value) {
    send_json(ws, &json!({"id": frame["id"], "result": result})).await;
}

async fn wait_active_conn(hub: &Hub, machine_id: &str) -> u64 {
    for _ in 0..200 {
        if let Some(conn_id) = hub
            .state
            .runners
            .read()
            .await
            .get(machine_id)
            .map(|handle| handle.conn_id)
        {
            return conn_id;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("active runner for {machine_id} was not registered");
}

async fn wait_candidate(hub: &Hub, machine_id: &str) {
    for _ in 0..200 {
        if hub
            .state
            .candidate_runners
            .read()
            .await
            .contains_key(machine_id)
        {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("candidate for {machine_id} was not registered");
}

#[tokio::test]
async fn candidate_cutover_waits_for_gateway_ack_drains_old_and_fails_back() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let mut active = hello_ab(&hub, "m-ab", "a", 1, "active", true).await;
    let active_conn = wait_active_conn(&hub, "m-ab").await;

    let mut candidate = hello_ab(&hub, "m-ab", "b", 2, "candidate", true).await;
    wait_candidate(&hub, "m-ab").await;
    let configure = recv_until_method(
        &mut candidate,
        "hub.gateway.configure",
        Duration::from_secs(5),
    )
    .await
    .expect("candidate receives first gateway configure");
    assert_eq!(configure["params"]["runtimeId"], "m-ab");
    // ACK gate: before candidate answers `hub.gateway.configure`, the old
    // active connection stays the machine's active route.
    {
        let guard = hub.state.runners.read().await;
        assert_eq!(guard.get("m-ab").expect("active").conn_id, active_conn);
        let candidate_handle = hub
            .state
            .candidate_runners
            .read()
            .await
            .get("m-ab")
            .cloned()
            .expect("candidate registered separately");
        assert_eq!(candidate_handle.generation, Some(2));
        assert_eq!(candidate_handle.role, "candidate");
    }
    ack_result(
        &mut candidate,
        &configure,
        json!({"runtimeId": "m-ab", "revision": 0, "applied": 0}),
    )
    .await;

    let cutover = recv_until_method(&mut candidate, "hub.cutover", Duration::from_secs(5))
        .await
        .expect("candidate receives hub.cutover after gateway ACK");
    assert_eq!(cutover["params"]["slot"], "b");
    assert_eq!(cutover["params"]["generation"], 2);
    ack_result(
        &mut candidate,
        &cutover,
        json!({"ok": true, "activeSlot": "b", "activeGeneration": 2}),
    )
    .await;

    for _ in 0..100 {
        if hub
            .state
            .runners
            .read()
            .await
            .get("m-ab")
            .is_some_and(|handle| handle.conn_id != active_conn)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let new_active = hub
        .state
        .runners
        .read()
        .await
        .get("m-ab")
        .cloned()
        .expect("new active runner");
    assert_ne!(new_active.conn_id, active_conn);
    assert_eq!(new_active.slot.as_deref(), Some("b"));
    assert_eq!(new_active.generation, Some(2));
    assert_eq!(new_active.role, "active");
    assert!(
        !hub.state
            .candidate_runners
            .read()
            .await
            .contains_key("m-ab")
    );

    let drain = recv_until_method(&mut active, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old generation receives hub.drain");
    assert_eq!(drain["params"]["reason"], "runtime_upgraded");
    {
        let draining = hub.state.draining_runners.read().await;
        assert!(
            draining
                .get("m-ab")
                .is_some_and(|list| list.iter().any(|handle| handle.conn_id == active_conn)),
            "old active generation is kept as draining"
        );
    }
    assert_eq!(
        hub.state
            .active_generations
            .read()
            .await
            .get("m-ab")
            .copied(),
        Some(2)
    );
    assert_eq!(
        db.store.machine_active_generation("m-ab").await.unwrap(),
        Some(2)
    );
    assert_eq!(
        hub.state
            .runner_by_conn_id(active_conn)
            .await
            .expect("affinity lookup finds draining owner")
            .conn_id,
        active_conn
    );

    // Candidate B dies while A is still draining: the hub fails back to A,
    // promotes it to active, persists generation 1 and tells it `hub.resume`.
    let _ = candidate.close(None).await;
    let resume = recv_until_method(&mut active, "hub.resume", Duration::from_secs(5))
        .await
        .expect("draining generation receives hub.resume on failback");
    assert_eq!(resume["method"], "hub.resume");
    for _ in 0..100 {
        if hub
            .state
            .runners
            .read()
            .await
            .get("m-ab")
            .is_some_and(|handle| handle.conn_id == active_conn)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let restored = hub
        .state
        .runners
        .read()
        .await
        .get("m-ab")
        .cloned()
        .expect("fallback runner active");
    assert_eq!(restored.conn_id, active_conn);
    assert_eq!(restored.role, "active");
    assert_eq!(
        db.store.machine_active_generation("m-ab").await.unwrap(),
        Some(1)
    );
    assert!(!hub.state.draining_runners.read().await.contains_key("m-ab"));
    db.cleanup().await;
}

#[tokio::test]
async fn failed_candidate_gateway_ack_aborts_cutover_and_drains_candidate() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let _active = hello_ab(&hub, "m-ab-fail", "a", 1, "active", true).await;
    let active_conn = wait_active_conn(&hub, "m-ab-fail").await;
    let mut candidate = hello_ab(&hub, "m-ab-fail", "b", 2, "candidate", true).await;
    wait_candidate(&hub, "m-ab-fail").await;
    let configure = recv_until_method(
        &mut candidate,
        "hub.gateway.configure",
        Duration::from_secs(5),
    )
    .await
    .expect("configure request");
    send_json(
        &mut candidate,
        &json!({
            "id": configure["id"],
            "error": {"code": "gateway_failed", "message": "routes rejected"}
        }),
    )
    .await;
    let drain = recv_until_method(&mut candidate, "hub.drain", Duration::from_secs(3))
        .await
        .expect("aborted candidate receives hub.drain");
    assert_eq!(
        drain["params"]["reason"],
        "candidate_gateway_configure_failed"
    );
    assert_eq!(
        hub.state
            .runners
            .read()
            .await
            .get("m-ab-fail")
            .expect("active")
            .conn_id,
        active_conn,
        "old active stays untouched when candidate ACK fails"
    );
    assert!(
        !hub.state
            .candidate_runners
            .read()
            .await
            .contains_key("m-ab-fail")
    );
    db.cleanup().await;
}

#[tokio::test]
async fn stale_active_generation_is_demoted_and_draining_gen_is_rejected_when_newer() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let _new_active = hello_ab(&hub, "m-ab-stale", "b", 2, "active", false).await;
    let new_conn = wait_active_conn(&hub, "m-ab-stale").await;
    // Old generation A reconnects with role=active after the cutover: it is
    // demoted to draining instead of displacing active B.
    let _old_active = hello_ab(&hub, "m-ab-stale", "a", 1, "active", false).await;
    for _ in 0..200 {
        if hub
            .state
            .draining_runners
            .read()
            .await
            .get("m-ab-stale")
            .is_some_and(|list| list.len() == 1)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        hub.state
            .runners
            .read()
            .await
            .get("m-ab-stale")
            .expect("active")
            .conn_id,
        new_conn
    );
    let draining = hub.state.draining_runners.read().await;
    let list = draining.get("m-ab-stale").expect("demoted to draining");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].slot.as_deref(), Some("a"));
    assert_eq!(list[0].generation, Some(1));
    assert_eq!(list[0].role, "draining");
    drop(draining);
    db.cleanup().await;
}
