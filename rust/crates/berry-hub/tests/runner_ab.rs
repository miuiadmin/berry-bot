//! P12 Agent Runtime A/B dual-generation cutover over the real hub WebSocket.

mod common;

use std::time::Duration;

use berry_hub::state::{ActiveTurn, now_ms};
use berry_protocol::{BerryEvent, BerryEventPayload, Channel, TurnJobState};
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

async fn hello_ab_with_caps(
    hub: &Hub,
    machine_id: &str,
    slot: &str,
    generation: u64,
    role: &str,
    gateway_routes: bool,
    extra_caps: Value,
) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    let mut capabilities = json!({
        "gatewayRoutes": gateway_routes,
        "acceptedReceipt": true
    });
    if let Some(extra) = extra_caps.as_object() {
        for (key, value) in extra {
            capabilities[key] = value.clone();
        }
    }
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "0.2.87",
                "capabilities": capabilities,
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

async fn create_session_on(client: &Client, hub: &Hub, machine_id: &str, title: &str) -> String {
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine_id, "agent": "claude", "title": title}))
        .send()
        .await
        .expect("POST session")
        .json()
        .await
        .expect("session json");
    created["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string()
}

async fn insert_active_turn(hub: &Hub, session: &str, turn_id: &str, machine: &str, conn_id: u64) {
    hub.state.active_turns.write().await.insert(
        session.to_string(),
        ActiveTurn {
            turn_id: Some(turn_id.to_string()),
            started_at_ms: now_ms() - 500,
            waiting_since_ms: now_ms() - 500,
            machine_id: Some(machine.to_string()),
            command_id: None,
            prompt_message_id: None,
            started: true,
            conn_id: Some(conn_id),
        },
    );
}

async fn send_turn_ended(runner: &mut Ws, id: &str, session: &str, turn_id: &str, outcome: &str) {
    let mut event = BerryEvent::new(
        format!("evt-ended-{id}"),
        session.to_string(),
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: outcome.to_string(),
            stop_reason: Some("end_turn".into()),
            num_turns: Some(1),
            duration_ms: Some(10),
            error: None,
            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    event.turn_id = Some(turn_id.to_string());
    event.timestamp = now_ms();
    send_json(
        runner,
        &json!({
            "id": id,
            "method": "runner.event",
            "params": {"events": [event]}
        }),
    )
    .await;
    let resp = recv_response(runner, id, Duration::from_secs(5))
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event failed: {resp}");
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

/// A newer active generation connecting directly (without the candidate
/// step) proactively drains the old active generation: it moves to
/// `draining`, receives `hub.drain`, keeps its in-flight turn affinity, and
/// new traffic only reaches the new active generation.
#[tokio::test]
async fn newer_active_generation_drains_old_generation_and_keeps_traffic_on_active() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-direct";
    let mut old = hello_ab(&hub, machine, "a", 1, "active", false).await;
    let old_conn = wait_active_conn(&hub, machine).await;
    let client = Client::new();
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine, "agent": "claude", "title": "direct drain"}))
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
    hub.state.active_turns.write().await.insert(
        session.clone(),
        ActiveTurn {
            turn_id: Some("turn-old".into()),
            started_at_ms: now_ms() - 500,
            waiting_since_ms: now_ms() - 500,
            machine_id: Some(machine.into()),
            command_id: None,
            prompt_message_id: None,
            started: true,
            conn_id: Some(old_conn),
        },
    );

    let mut new_active = hello_ab(&hub, machine, "b", 2, "active", false).await;
    let mut new_conn = old_conn;
    for _ in 0..200 {
        if let Some(conn) = hub
            .state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id)
            && conn != old_conn
        {
            new_conn = conn;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_ne!(new_conn, old_conn, "new active generation registered");
    let drain = recv_until_method(&mut old, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old active receives hub.drain instead of being dropped");
    assert_eq!(drain["params"]["reason"], "runtime_upgraded");
    assert_eq!(drain["params"]["successorGeneration"], 2);
    {
        let draining = hub.state.draining_runners.read().await;
        let list = draining.get(machine).expect("old active moved to draining");
        assert!(list.iter().any(|handle| handle.conn_id == old_conn));
        assert!(list.iter().all(|handle| handle.conn_id != new_conn));
    }
    {
        let turns = hub.state.active_turns.read().await;
        let turn = turns.get(&session).expect("old turn preserved");
        assert_eq!(
            turn.conn_id,
            Some(old_conn),
            "turn stays owned by draining A"
        );
    }
    assert_eq!(
        hub.state.runner_by_conn_id(old_conn).await.map(|h| h.role),
        Some("draining".to_string())
    );

    // Approval for the in-flight turn still hits draining A, never active B.
    let permission = client
        .post(hub.url(&format!("/api/v1/sessions/{session}/permissions/perm-old")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .expect("POST permission");
    assert_eq!(permission.status(), reqwest::StatusCode::ACCEPTED);
    let frame = recv_until_method(
        &mut old,
        "hub.command.respond_permission",
        Duration::from_secs(3),
    )
    .await
    .expect("draining A receives approval");
    assert_eq!(frame["params"]["requestId"], "perm-old");
    while let Some(frame) = recv_json(&mut new_active, Duration::from_millis(100)).await {
        assert_ne!(
            frame["method"], "hub.command.respond_permission",
            "new active must not receive old turn approval: {frame}"
        );
    }

    // A new session's prompt goes only to the active B generation.
    let created2: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine, "agent": "claude", "title": "new traffic"}))
        .send()
        .await
        .expect("POST session 2")
        .json()
        .await
        .expect("session 2 json");
    let session2 = created2["session"]["id"]
        .as_str()
        .expect("session 2 id")
        .to_string();
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session2}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "route to active", "clientMessageId": "cm-active"}))
        .send()
        .await
        .expect("POST prompt");
    assert!(
        prompt.status().is_success(),
        "prompt status {}",
        prompt.status()
    );
    let prompt_frame = recv_until_method(
        &mut new_active,
        "hub.command.prompt",
        Duration::from_secs(3),
    )
    .await
    .expect("new active receives new prompt");
    assert_eq!(prompt_frame["params"]["sessionId"], session2);
    assert!(
        recv_until_method(&mut old, "hub.command.prompt", Duration::from_millis(150))
            .await
            .is_none(),
        "draining generation must not receive new prompts"
    );
    db.cleanup().await;
}

/// A drain-mode cutover ("Hub 主动排水") holds new prompts and waits for the
/// old active generation's in-flight turns; when the drain budget expires the
/// cutover is forced and the old generation finishes its turn in `draining`.
#[tokio::test]
async fn drain_mode_cutover_waits_for_inflight_then_forces_at_timeout() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-drain";
    let mut old = hello_ab(&hub, machine, "a", 1, "active", false).await;
    let old_conn = wait_active_conn(&hub, machine).await;
    let client = Client::new();
    let created: Value = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"machineId": machine, "agent": "claude", "title": "drain"}))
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
    hub.state.active_turns.write().await.insert(
        session.clone(),
        ActiveTurn {
            turn_id: Some("turn-drain".into()),
            started_at_ms: now_ms() - 500,
            waiting_since_ms: now_ms() - 500,
            machine_id: Some(machine.into()),
            command_id: None,
            prompt_message_id: None,
            started: true,
            conn_id: Some(old_conn),
        },
    );
    // Bound the drain lease so the forced-cutover branch is exercised
    // quickly while still leaving a comfortable "waiting" window first.
    hub.state.set_machine_draining_for(machine, 400);
    let mut candidate = hello_ab(&hub, machine, "b", 2, "candidate", false).await;
    wait_candidate(&hub, machine).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        hub.state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id),
        Some(old_conn),
        "cutover waits while the old generation still has in-flight work"
    );
    assert!(
        recv_json(&mut candidate, Duration::from_millis(50))
            .await
            .is_none(),
        "no hub.cutover before the drain wait completes or times out"
    );
    let cutover = recv_until_method(&mut candidate, "hub.cutover", Duration::from_secs(3))
        .await
        .expect("forced cutover arrives after the drain budget");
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
            .is_some_and(|handle| handle.conn_id != old_conn)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let drain = recv_until_method(&mut old, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old generation drained after forced cutover");
    assert_eq!(drain["params"]["reason"], "runtime_upgraded");
    assert!(!hub.state.is_machine_draining(machine));
    {
        let turns = hub.state.active_turns.read().await;
        assert_eq!(
            turns.get(&session).and_then(|turn| turn.conn_id),
            Some(old_conn),
            "forced cutover leaves the in-flight turn on the draining owner"
        );
    }
    db.cleanup().await;
}

/// Shim rollback coordination: the restored previous generation reports
/// `rollbackFromGeneration` in hello, is accepted back as active (even when
/// reconnecting as `draining`), receives `hub.resume`, and overwrites the
/// persisted active generation.
#[tokio::test]
async fn rollback_aware_hello_restores_previous_generation_as_active() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-rollback";
    let _new_active = hello_ab(&hub, machine, "b", 2, "active", false).await;
    let b_conn = wait_active_conn(&hub, machine).await;
    assert_eq!(
        db.store.machine_active_generation(machine).await.unwrap(),
        Some(2)
    );

    let mut restored = hello_ab_with_caps(
        &hub,
        machine,
        "a",
        1,
        "draining",
        false,
        json!({"rollbackFromGeneration": 2}),
    )
    .await;
    let resume = recv_until_method(&mut restored, "hub.resume", Duration::from_secs(3))
        .await
        .expect("rolled-back generation told hub.resume");
    assert_eq!(resume["method"], "hub.resume");
    let mut restored_conn = b_conn;
    for _ in 0..200 {
        if let Some(handle) = hub.state.runners.read().await.get(machine).cloned()
            && handle.generation == Some(1)
        {
            restored_conn = handle.conn_id;
            assert_eq!(handle.role, "active");
            assert_eq!(handle.slot.as_deref(), Some("a"));
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_ne!(
        restored_conn, b_conn,
        "rolled-back generation takes active again"
    );
    assert_eq!(
        hub.state
            .active_generations
            .read()
            .await
            .get(machine)
            .copied(),
        Some(1)
    );
    assert_eq!(
        db.store.machine_active_generation(machine).await.unwrap(),
        Some(1)
    );
    assert!(
        !hub.state
            .draining_runners
            .read()
            .await
            .contains_key(machine),
        "rolled-back generation is not left in draining"
    );
    db.cleanup().await;
}

/// Drain-mode cutover with several concurrent in-flight turns: the hub keeps
/// waiting while any of the retiring generation's turns still runs and cuts
/// over as soon as the last one ends, well before the drain budget expires.
#[tokio::test]
async fn drain_mode_cutover_waits_for_concurrent_turns_and_cuts_over_early() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-drain-concurrent";
    let mut old = hello_ab(&hub, machine, "a", 1, "active", false).await;
    let old_conn = wait_active_conn(&hub, machine).await;
    let client = Client::new();
    let s1 = create_session_on(&client, &hub, machine, "drain-c1").await;
    let s2 = create_session_on(&client, &hub, machine, "drain-c2").await;
    insert_active_turn(&hub, &s1, "turn-c1", machine, old_conn).await;
    insert_active_turn(&hub, &s2, "turn-c2", machine, old_conn).await;
    // Generous drain budget: the early-cutover branch must not wait for it.
    hub.state.set_machine_draining_for(machine, 10_000);
    let mut candidate = hello_ab(&hub, machine, "b", 2, "candidate", false).await;
    wait_candidate(&hub, machine).await;
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        hub.state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id),
        Some(old_conn),
        "cutover waits while both old-generation turns run"
    );
    assert!(
        recv_json(&mut candidate, Duration::from_millis(30))
            .await
            .is_none(),
        "no hub.cutover before the in-flight turns end"
    );

    // First of two concurrent turns ends: the second one still holds cutover.
    send_turn_ended(&mut old, "end-1", &s1, "turn-c1", "completed").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        hub.state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id),
        Some(old_conn),
        "one remaining in-flight turn still holds the cutover"
    );
    assert!(
        recv_json(&mut candidate, Duration::from_millis(30))
            .await
            .is_none(),
        "no hub.cutover while the second turn still runs"
    );

    // Last turn ends: the hub cuts over immediately instead of waiting out
    // the 10s drain budget.
    let ended_at = tokio::time::Instant::now();
    send_turn_ended(&mut old, "end-2", &s2, "turn-c2", "completed").await;
    let cutover = recv_until_method(&mut candidate, "hub.cutover", Duration::from_secs(2))
        .await
        .expect("cutover after the last concurrent turn ended");
    assert!(
        ended_at.elapsed() < Duration::from_secs(3),
        "cutover waited for the drain deadline instead of the last turn end: {:?}",
        ended_at.elapsed()
    );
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
            .is_some_and(|handle| handle.conn_id != old_conn)
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let drain = recv_until_method(&mut old, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old generation receives hub.drain after early cutover");
    assert_eq!(drain["params"]["reason"], "runtime_upgraded");
    for _ in 0..100 {
        if !hub.state.is_machine_draining(machine) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(!hub.state.is_machine_draining(machine));
    {
        let turns = hub.state.active_turns.read().await;
        assert!(!turns.contains_key(&s1) && !turns.contains_key(&s2));
    }
    db.cleanup().await;
}

/// Forced cutover at the drain deadline with concurrent in-flight turns on the
/// retiring generation: both turns stay bound to it, its approvals/cancels all
/// land there, and new prompts only reach the new active generation.
#[tokio::test]
async fn drain_mode_forced_cutover_keeps_concurrent_turn_affinity_and_new_traffic_on_active() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-drain-force-concurrent";
    let mut old = hello_ab(&hub, machine, "a", 1, "active", false).await;
    let old_conn = wait_active_conn(&hub, machine).await;
    let client = Client::new();
    let s1 = create_session_on(&client, &hub, machine, "force-c1").await;
    let s2 = create_session_on(&client, &hub, machine, "force-c2").await;
    insert_active_turn(&hub, &s1, "turn-f1", machine, old_conn).await;
    insert_active_turn(&hub, &s2, "turn-f2", machine, old_conn).await;
    hub.state.set_machine_draining_for(machine, 350);
    let mut candidate = hello_ab(&hub, machine, "b", 2, "candidate", false).await;
    wait_candidate(&hub, machine).await;
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        hub.state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id),
        Some(old_conn),
        "cutover waits while both concurrent turns are in flight"
    );
    let cutover = recv_until_method(&mut candidate, "hub.cutover", Duration::from_secs(3))
        .await
        .expect("forced cutover after the drain budget expired");
    ack_result(
        &mut candidate,
        &cutover,
        json!({"ok": true, "activeSlot": "b", "activeGeneration": 2}),
    )
    .await;
    let mut new_conn = old_conn;
    for _ in 0..200 {
        if let Some(conn) = hub
            .state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id)
            && conn != old_conn
        {
            new_conn = conn;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_ne!(new_conn, old_conn);
    let drain = recv_until_method(&mut old, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old generation drained after forced cutover");
    assert_eq!(drain["params"]["reason"], "runtime_upgraded");
    {
        let turns = hub.state.active_turns.read().await;
        assert_eq!(
            turns.get(&s1).and_then(|turn| turn.conn_id),
            Some(old_conn),
            "first concurrent turn stays on the draining owner"
        );
        assert_eq!(
            turns.get(&s2).and_then(|turn| turn.conn_id),
            Some(old_conn),
            "second concurrent turn stays on the draining owner"
        );
    }
    for (session, request) in [(&s1, "perm-f1"), (&s2, "perm-f2")] {
        let permission = client
            .post(hub.url(&format!("/api/v1/sessions/{session}/permissions/{request}")))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"optionId": "allow"}))
            .send()
            .await
            .expect("POST permission");
        assert_eq!(permission.status(), reqwest::StatusCode::ACCEPTED);
        let frame = recv_until_method(
            &mut old,
            "hub.command.respond_permission",
            Duration::from_secs(3),
        )
        .await
        .expect("draining owner receives approval for its concurrent turn");
        assert_eq!(frame["params"]["sessionId"], session.as_str());
        assert_eq!(frame["params"]["requestId"], request);
    }
    let cancel = client
        .post(hub.url(&format!("/api/v1/sessions/{s2}/cancel")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"reason": "test"}))
        .send()
        .await
        .expect("POST cancel");
    assert_eq!(cancel.status(), reqwest::StatusCode::ACCEPTED);
    let cancel_frame = recv_until_method(&mut old, "hub.command.cancel", Duration::from_secs(3))
        .await
        .expect("draining owner receives cancel for its concurrent turn");
    assert_eq!(cancel_frame["params"]["sessionId"], s2.as_str());
    assert_eq!(cancel_frame["params"]["turnId"], "turn-f2");

    let s3 = create_session_on(&client, &hub, machine, "force-new").await;
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{s3}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "route to active", "clientMessageId": "cm-force-active"}))
        .send()
        .await
        .expect("POST prompt");
    assert!(
        prompt.status().is_success(),
        "prompt status {}",
        prompt.status()
    );
    let prompt_frame =
        recv_until_method(&mut candidate, "hub.command.prompt", Duration::from_secs(3))
            .await
            .expect("new active generation receives new prompt");
    assert_eq!(prompt_frame["params"]["sessionId"], s3.as_str());
    while let Some(frame) = recv_json(&mut candidate, Duration::from_millis(120)).await {
        let method = frame["method"].as_str().unwrap_or_default();
        assert!(
            !method.starts_with("hub.command.respond_permission") && method != "hub.command.cancel",
            "new active must not receive draining generation control frames: {frame}"
        );
    }
    assert!(
        recv_until_method(&mut old, "hub.command.prompt", Duration::from_millis(120))
            .await
            .is_none(),
        "draining generation must not receive new prompts"
    );
    db.cleanup().await;
}

/// At most two older generations are kept as draining; a fourth direct active
/// takeover evicts the oldest draining generation and keeps the two newest.
#[tokio::test]
async fn draining_generations_are_capped_at_two_and_keep_the_newest() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-drain-cap";
    let mut gen1 = hello_ab(&hub, machine, "a", 1, "active", false).await;
    let gen1_conn = wait_active_conn(&hub, machine).await;
    let _gen2 = hello_ab(&hub, machine, "b", 2, "active", false).await;
    let _ = recv_until_method(&mut gen1, "hub.drain", Duration::from_secs(3)).await;
    let mut gen2_conn = gen1_conn;
    for _ in 0..200 {
        if let Some(conn) = hub
            .state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id)
            && conn != gen1_conn
        {
            gen2_conn = conn;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let mut gen2 = hello_ab(&hub, machine, "a", 3, "active", false).await;
    let _ = recv_until_method(&mut gen2, "hub.drain", Duration::from_secs(3)).await;
    let mut gen3_conn = gen2_conn;
    for _ in 0..200 {
        if let Some(conn) = hub
            .state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id)
            && conn != gen2_conn
        {
            gen3_conn = conn;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    {
        let draining = hub.state.draining_runners.read().await;
        let list = draining.get(machine).expect("two draining generations");
        assert_eq!(list.len(), 2);
    }
    let _gen4 = hello_ab(&hub, machine, "b", 4, "active", false).await;
    let _ = recv_until_method(&mut gen2, "hub.drain", Duration::from_secs(3)).await;
    let mut gen4_conn = gen3_conn;
    for _ in 0..200 {
        if let Some(conn) = hub
            .state
            .runners
            .read()
            .await
            .get(machine)
            .map(|handle| handle.conn_id)
            && conn != gen3_conn
        {
            gen4_conn = conn;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_ne!(gen4_conn, gen3_conn);
    for _ in 0..100 {
        let generations: Vec<u64> = {
            let draining = hub.state.draining_runners.read().await;
            draining
                .get(machine)
                .map(|list| list.iter().filter_map(|handle| handle.generation).collect())
                .unwrap_or_default()
        };
        if generations == vec![2, 3] {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    {
        let draining = hub.state.draining_runners.read().await;
        let list = draining
            .get(machine)
            .expect("two newest draining generations");
        let mut generations: Vec<u64> =
            list.iter().filter_map(|handle| handle.generation).collect();
        generations.sort_unstable();
        assert_eq!(
            generations,
            vec![2, 3],
            "oldest draining generation (1) is evicted when a third older one arrives"
        );
        assert!(
            list.iter().all(|handle| handle.conn_id != gen1_conn),
            "evicted gen1 connection is no longer draining"
        );
        assert!(
            list.iter().any(|handle| handle.conn_id == gen2_conn)
                && list.iter().any(|handle| handle.conn_id == gen3_conn)
        );
    }
    for _ in 0..100 {
        if hub.state.runner_by_conn_id(gen1_conn).await.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        hub.state.runner_by_conn_id(gen1_conn).await.is_none(),
        "evicted draining generation was disconnected"
    );
    db.cleanup().await;
}

/// Hub restart keeps a draining generation's live turn lease through the
/// renewal sweep: the persisted conn id may be stale (even colliding with the
/// new active connection id), but the live draining owner reported in hello
/// wins, its lease is renewed on that owner and not hijacked by active B.
#[tokio::test]
async fn hub_restart_keeps_draining_lease_owner_across_renewal_sweep() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-restart-lease";
    let mut active = hello_ab(&hub, machine, "a", 1, "active", false).await;
    let old_conn = wait_active_conn(&hub, machine).await;
    let client = Client::new();
    let session = create_session_on(&client, &hub, machine, "restart lease").await;

    // A real in-flight turn job: prompt -> receipt accepted -> turn.started.
    let prompt = client
        .post(hub.url(&format!("/api/v1/sessions/{session}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "prompt": "lease turn",
            "clientMessageId": "cm-lease",
            "commandId": "cmd-lease"
        }))
        .send()
        .await
        .expect("POST prompt");
    assert_eq!(prompt.status(), reqwest::StatusCode::ACCEPTED);
    let command = recv_until_method(&mut active, "hub.command.prompt", Duration::from_secs(3))
        .await
        .expect("active receives prompt command");
    let turn_id = command["params"]["turnId"]
        .as_str()
        .expect("turnId")
        .to_string();
    let command_id = command["params"]["commandId"]
        .as_str()
        .expect("commandId")
        .to_string();
    send_json(
        &mut active,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": command_id, "state": "accepted"}
        }),
    )
    .await;
    let mut started = BerryEvent::new(
        "evt-lease-started",
        session.clone(),
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    started.turn_id = Some(turn_id.clone());
    started.timestamp = now_ms();
    send_json(
        &mut active,
        &json!({"id": "start-lease", "method": "runner.event", "params": {"events": [started]}}),
    )
    .await;
    let resp = recv_response(&mut active, "start-lease", Duration::from_secs(5))
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "turn.started rejected: {resp}");
    let job = {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        loop {
            let job = hub
                .state
                .store
                .find_turn_job_by_prompt(&session, "cm-lease")
                .await
                .expect("ledger lookup")
                .expect("lease job exists");
            if matches!(job.state, TurnJobState::Running { .. }) {
                break job;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "job never reached Running: {job:?}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };
    assert_eq!(job.state.lease_conn_id(), Some(old_conn));

    // Cut over to B: A becomes draining and keeps its in-flight job lease.
    let mut candidate = hello_ab(&hub, machine, "b", 2, "candidate", false).await;
    wait_candidate(&hub, machine).await;
    let cutover = recv_until_method(&mut candidate, "hub.cutover", Duration::from_secs(3))
        .await
        .expect("candidate cutover");
    ack_result(
        &mut candidate,
        &cutover,
        json!({"ok": true, "activeSlot": "b", "activeGeneration": 2}),
    )
    .await;
    let _ = recv_until_method(&mut active, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old active drained");
    for _ in 0..100 {
        if db.store.machine_active_generation(machine).await.unwrap() == Some(2) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        db.store.machine_active_generation(machine).await.unwrap(),
        Some(2)
    );

    // Hub restart: both connections drop, the in-process hub ends, a new hub
    // comes up on the same store with empty in-memory generation maps.
    let _ = active.close(None).await;
    let _ = candidate.close(None).await;
    hub.abort();
    tokio::time::sleep(Duration::from_millis(60)).await;
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    assert!(hub.state.active_generations.read().await.is_empty());

    // Old A reattaches as draining with the in-flight turn it reported.
    let mut old_a = hello_ab_with_turns(
        &hub,
        machine,
        "a",
        1,
        "draining",
        false,
        Some(vec![json!({
            "sessionId": session,
            "turnId": turn_id,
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
    // New active B reconnects as generation 2.
    let _new_b = hello_ab(&hub, machine, "b", 2, "active", false).await;
    let b_conn = wait_active_conn(&hub, machine).await;
    assert_ne!(b_conn, a_conn);
    for _ in 0..200 {
        if hub.state.active_turns.read().await.contains_key(&session) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    {
        let turns = hub.state.active_turns.read().await;
        assert_eq!(
            turns.get(&session).and_then(|turn| turn.conn_id),
            Some(a_conn)
        );
    }
    let before = hub
        .state
        .store
        .find_turn_job_by_prompt(&session, "cm-lease")
        .await
        .expect("ledger lookup")
        .expect("job survives restart");
    assert!(
        matches!(before.state, TurnJobState::Running { .. }),
        "job stayed in flight across restart: {:?}",
        before.state
    );
    assert_eq!(before.state.lease_conn_id(), Some(old_conn));

    // Simulate the post-restart numbering hazard: the persisted conn id is
    // stale and collides with the new active generation's connection id, and
    // the lease deadline has lapsed. The live draining owner from hello must
    // still keep the lease.
    sqlx::query("UPDATE turn_jobs SET conn_id = ?, lease_expires_at_ms = 1 WHERE job_id = ?")
        .bind(b_conn as i64)
        .bind(&before.job_id)
        .execute(hub.state.store.pool())
        .await
        .expect("simulate stale lease connection");
    berry_hub::turn_ledger::renew_online_machine_leases(&hub.state).await;
    let renewed = hub
        .state
        .store
        .find_turn_job_by_prompt(&session, "cm-lease")
        .await
        .expect("ledger lookup")
        .expect("job after renewal");
    assert!(
        matches!(renewed.state, TurnJobState::Running { .. }),
        "renewal must not expire a live draining owner's turn: {:?}",
        renewed.state
    );
    assert_eq!(
        renewed.state.lease_conn_id(),
        Some(a_conn),
        "lease stays with the live draining owner, not new active B"
    );
    assert_eq!(renewed.revision, before.revision, "renewal keeps revision");
    assert!(
        renewed.state.lease_expires_at_ms().unwrap_or(0) > berry_hub::state::now_ms(),
        "renewed lease is in the future: {:?}",
        renewed.state
    );

    // The draining owner still receives control frames for its turn.
    let permission = client
        .post(hub.url(&format!(
            "/api/v1/sessions/{session}/permissions/perm-lease"
        )))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .expect("POST permission");
    assert_eq!(permission.status(), reqwest::StatusCode::ACCEPTED);
    let frame = recv_until_method(
        &mut old_a,
        "hub.command.respond_permission",
        Duration::from_secs(3),
    )
    .await
    .expect("draining A receives approval after restart+renewal");
    assert_eq!(frame["params"]["requestId"], "perm-lease");
    db.cleanup().await;
}

/// PTY affinity across a cutover: the old generation's terminal receives
/// `terminal.exit(reason="runtime_upgraded")` without blocking the drain, a
/// new terminal always opens on the active generation, and the draining
/// generation gets no new PTY.
#[tokio::test]
async fn cutover_exits_old_pty_with_runtime_upgraded_and_new_pty_routes_to_active() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let machine = "m-ab-pty";
    let mut active = hello_ab(&hub, machine, "a", 1, "active", false).await;
    let _old_conn = wait_active_conn(&hub, machine).await;
    let client = Client::new();
    let session = create_session_on(&client, &hub, machine, "pty handoff").await;
    let mut terminal = connect_ws(
        &hub.ws_url(&format!(
            "/ws/v1/terminal?token={CLIENT_TOKEN}&sessionId={session}"
        )),
        None,
    )
    .await
    .expect("connect terminal ws");
    send_json(
        &mut terminal,
        &json!({
            "method": "terminal.open",
            "params": {"sessionId": session, "cols": 80, "rows": 24}
        }),
    )
    .await;
    let open_cmd = recv_until_method(
        &mut active,
        "hub.command.terminal_open",
        Duration::from_secs(3),
    )
    .await
    .expect("active generation opens the PTY");
    let old_term = open_cmd["params"]["terminalId"]
        .as_str()
        .expect("terminalId")
        .to_string();
    let opened = recv_until_method(&mut terminal, "terminal.opened", Duration::from_secs(3))
        .await
        .expect("terminal.opened");
    assert_eq!(opened["params"]["terminalId"], old_term.as_str());

    // Cutover to B (no in-flight turns needed): the old PTY is ended with a
    // one-time `runtime_upgraded` reason instead of holding the drain.
    let mut candidate = hello_ab(&hub, machine, "b", 2, "candidate", false).await;
    wait_candidate(&hub, machine).await;
    let cutover = recv_until_method(&mut candidate, "hub.cutover", Duration::from_secs(3))
        .await
        .expect("candidate cutover");
    ack_result(
        &mut candidate,
        &cutover,
        json!({"ok": true, "activeSlot": "b", "activeGeneration": 2}),
    )
    .await;
    let _ = recv_until_method(&mut active, "hub.drain", Duration::from_secs(3))
        .await
        .expect("old generation drained");
    let exit = recv_until_method(&mut terminal, "terminal.exit", Duration::from_secs(3))
        .await
        .expect("old PTY exits with a reason on cutover");
    assert_eq!(exit["params"]["terminalId"], old_term.as_str());
    assert_eq!(exit["params"]["reason"], "runtime_upgraded");
    assert!(exit["params"]["exitCode"].is_null());

    // A fresh terminal open now routes only to the active B generation.
    send_json(
        &mut terminal,
        &json!({
            "method": "terminal.open",
            "params": {"sessionId": session, "cols": 100, "rows": 30}
        }),
    )
    .await;
    let new_open = recv_until_method(
        &mut candidate,
        "hub.command.terminal_open",
        Duration::from_secs(3),
    )
    .await
    .expect("new PTY opens on the active generation");
    let new_term = new_open["params"]["terminalId"]
        .as_str()
        .expect("new terminalId")
        .to_string();
    assert_ne!(
        new_term, old_term,
        "a new PTY is created after the old one was ended"
    );
    let new_opened = recv_until_method(&mut terminal, "terminal.opened", Duration::from_secs(3))
        .await
        .expect("new terminal.opened");
    assert_eq!(new_opened["params"]["terminalId"], new_term.as_str());
    assert!(
        recv_until_method(
            &mut active,
            "hub.command.terminal_open",
            Duration::from_millis(150)
        )
        .await
        .is_none(),
        "draining generation must not receive new PTYs"
    );
    db.cleanup().await;
}
