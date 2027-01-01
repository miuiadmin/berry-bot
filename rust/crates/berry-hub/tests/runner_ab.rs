//! P12 Agent Runtime A/B dual-generation cutover over the real hub WebSocket.

mod common;

use std::time::Duration;

use berry_hub::state::now_ms;
use berry_protocol::{BerryEvent, BerryEventPayload, Channel};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

async fn hello_ab(
    hub: &Hub,
    machine_id: &str,
    slot: &str,
    generation: u64,
    role: &str,
    gateway_routes: bool,
) -> Ws {
    hello_ab_with_turns(
        hub,
        machine_id,
        slot,
        generation,
        role,
        gateway_routes,
        None,
    )
    .await
}

async fn hello_ab_with_turns(
    hub: &Hub,
    machine_id: &str,
    slot: &str,
    generation: u64,
    role: &str,
    gateway_routes: bool,
    active_turns: Option<Vec<Value>>,
) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    let mut params = json!({
        "machineId": machine_id,
        "runnerVersion": "0.2.87",
        "capabilities": {"gatewayRoutes": gateway_routes, "acceptedReceipt": true},
        "slot": slot,
        "generation": generation,
        "role": role
    });
    if let Some(turns) = active_turns {
        params["activeTurns"] = json!(turns);
    }
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": params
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

/// After a hub restart the persisted `activeGeneration` from DB restores
/// `draining` reconnects: old generation A reattaches as draining (not active),
/// its in-flight turn is registered with conn affinity, events and
/// approval/cancel control frames all land on A, while new active B stays the
/// only route for new traffic.
#[tokio::test]
async fn hub_restart_reattaches_draining_generation_and_keeps_turn_affinity() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-restart";
    let mut active = hello_ab(&hub, machine, "a", 1, "active", true).await;
    let _active_conn = wait_active_conn(&hub, machine).await;
    let mut candidate = hello_ab(&hub, machine, "b", 2, "candidate", true).await;
    wait_candidate(&hub, machine).await;
    let configure = recv_until_method(
        &mut candidate,
        "hub.gateway.configure",
        Duration::from_secs(5),
    )
    .await
    .expect("candidate configure");
    ack_result(
        &mut candidate,
        &configure,
        json!({"runtimeId": machine, "revision": 0, "applied": 0}),
    )
    .await;
    let cutover = recv_until_method(&mut candidate, "hub.cutover", Duration::from_secs(5))
        .await
        .expect("candidate cutover");
    ack_result(
        &mut candidate,
        &cutover,
        json!({"ok": true, "activeSlot": "b", "activeGeneration": 2}),
    )
    .await;
    for _ in 0..200 {
        if hub
            .state
            .runners
            .read()
            .await
            .get(machine)
            .is_some_and(|handle| handle.generation == Some(2))
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let _drain = recv_until_method(&mut active, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old active drained");
    assert_eq!(
        db.store.machine_active_generation(machine).await.unwrap(),
        Some(2)
    );

    // A session exists on this machine before the hub restarts; A was running
    // its turn when the old hub went away.
    let client = Client::new();
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine, "agent": "claude", "title": "restart affinity"}))
        .send()
        .await
        .expect("POST session")
        .json()
        .await
        .expect("session json");
    let session = created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    // Simulate hub restart: both websockets drop and the in-process hub ends;
    // a new hub comes up on the same store with empty in-memory generation maps.
    let _ = active.close(None).await;
    let _ = candidate.close(None).await;
    hub.abort();
    tokio::time::sleep(Duration::from_millis(60)).await;
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    assert!(hub.state.active_generations.read().await.is_empty());

    // Old A reconnects as draining with its in-flight turn; the new hub reads
    // activeGeneration=2 from DB and accepts A as draining (never active).
    let mut old_a = hello_ab_with_turns(
        &hub,
        machine,
        "a",
        1,
        "draining",
        true,
        Some(vec![json!({
            "sessionId": session,
            "turnId": "turn_1",
            "startedAtMs": now_ms() - 1_000
        })]),
    )
    .await;
    let a_conn = {
        let mut found = None;
        for _ in 0..200 {
            {
                let draining = hub.state.draining_runners.read().await;
                found = draining
                    .get(machine)
                    .and_then(|list| list.first())
                    .map(|handle| handle.conn_id);
            }
            if found.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        found.expect("old A registered as draining after restart")
    };
    assert!(!hub.state.runners.read().await.contains_key(machine));
    for _ in 0..200 {
        if hub.state.active_turns.read().await.contains_key(&session) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    {
        let turns = hub.state.active_turns.read().await;
        let turn = turns.get(&session).expect("draining turn registered");
        assert_eq!(turn.conn_id, Some(a_conn));
        assert_eq!(turn.turn_id.as_deref(), Some("turn_1"));
    }

    // B reconnects as active generation 2: new traffic routes to B while A
    // stays in draining for its in-flight turn.
    let mut new_b = hello_ab(&hub, machine, "b", 2, "active", true).await;
    let b_conn = wait_active_conn(&hub, machine).await;
    assert_ne!(b_conn, a_conn);
    assert!(
        hub.state
            .draining_runners
            .read()
            .await
            .get(machine)
            .is_some_and(|list| list.iter().any(|handle| handle.conn_id == a_conn))
    );

    // Events from the draining generation are still accepted and persisted.
    let mut event = BerryEvent::new(
        "evt-restart-1",
        session.clone(),
        Channel::State,
        BerryEventPayload::TurnUpdated {
            status: Some("running".into()),
            data: None,
        },
    );
    event.turn_id = Some("turn_1".into());
    event.timestamp = now_ms();
    send_json(
        &mut old_a,
        &json!({
            "id": "ev1",
            "method": "runner.event",
            "params": {"events": [event]}
        }),
    )
    .await;
    let event_resp = recv_response(&mut old_a, "ev1", Duration::from_secs(5))
        .await
        .expect("runner.event response from draining A");
    assert!(
        event_resp.get("error").is_none(),
        "event rejected: {event_resp}"
    );
    let page = db
        .store
        .list_events(&session, None, 50)
        .await
        .expect("stored events");
    assert!(
        page.events.iter().any(|e| e.event_id == "evt-restart-1"),
        "draining A event was not persisted"
    );

    // Approval and cancel control frames must route to draining A (owner of
    // turn_1), never to the new active B.
    let permission = client
        .post(hub.url(&format!("/api/v1/sessions/{session}/permissions/perm-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .expect("POST permission response");
    assert_eq!(permission.status(), reqwest::StatusCode::ACCEPTED);
    let frame = recv_until_method(
        &mut old_a,
        "hub.command.respond_permission",
        Duration::from_secs(3),
    )
    .await
    .expect("draining A receives approval");
    assert_eq!(frame["params"]["sessionId"], session);
    assert_eq!(frame["params"]["requestId"], "perm-1");

    let cancel = client
        .post(hub.url(&format!("/api/v1/sessions/{session}/cancel")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"reason": "test"}))
        .send()
        .await
        .expect("POST cancel");
    assert_eq!(cancel.status(), reqwest::StatusCode::ACCEPTED);
    let frame = recv_until_method(&mut old_a, "hub.command.cancel", Duration::from_secs(3))
        .await
        .expect("draining A receives cancel");
    assert_eq!(frame["params"]["sessionId"], session);
    assert_eq!(frame["params"]["turnId"], "turn_1");

    while let Some(frame) = recv_json(&mut new_b, Duration::from_millis(150)).await {
        let method = frame["method"].as_str().unwrap_or_default();
        assert!(
            method != "hub.command.respond_permission" && method != "hub.command.cancel",
            "new active B must not receive draining A's control frame: {frame}"
        );
    }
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
