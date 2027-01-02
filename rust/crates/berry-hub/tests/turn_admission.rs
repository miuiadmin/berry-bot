//! Hub-owned machine admission: a runner with `maxConcurrentTurns` gets at
//! most that many turns at once; excess prompts stay in the durable queue
//! with a truthful `machine_capacity` wait instead of disappearing into the
//! runner's private semaphore.

mod common;

use std::time::Duration;

use berry_protocol::{
    BerryEvent, BerryEventPayload, BlockedBy, Channel, RunnerEventBatch, TurnJob, TurnJobAction,
    TurnJobClass, TurnJobCommand, TurnJobState,
};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

fn turn_started(event_id: &str, session_id: &str, turn_id: &str, timestamp: i64) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    ev.turn_id = Some(turn_id.to_string());
    ev.timestamp = timestamp;
    ev
}

fn turn_ended(event_id: &str, session_id: &str, turn_id: &str, timestamp: i64) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "completed".into(),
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
    ev.turn_id = Some(turn_id.to_string());
    ev.timestamp = timestamp;
    ev
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn post_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.post(hub.url(path)).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("POST request");
    let status = resp.status().as_u16();
    let value: Value = resp.json().await.expect("POST JSON response");
    (status, value)
}

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.get(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("GET request");
    let status = resp.status().as_u16();
    let value: Value = resp.json().await.expect("GET JSON response");
    (status, value)
}

async fn create_session(client: &Client, hub: &Hub, body: Value) -> Value {
    let (status, body) = post_json(client, hub, "/api/v1/sessions", body, Some(CLIENT_TOKEN)).await;
    assert!(
        status == 200 || status == 201,
        "create session: {status} {body}"
    );
    body["session"].clone()
}

/// Connect a runner whose hello advertises a turn capacity and optional
/// host-health snapshot.
async fn connect_runner_with_capacity_and_health(
    hub: &Hub,
    machine_id: &str,
    capacity: u32,
    host_health: Option<Value>,
) -> Ws {
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    let mut capabilities = json!({"test": true, "maxConcurrentTurns": capacity});
    if let Some(health) = host_health {
        capabilities["hostHealth"] = health;
    }
    send_json(
        &mut ws,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": machine_id,
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": capabilities
            }
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    ws
}

async fn connect_runner_with_capacity(hub: &Hub, machine_id: &str, capacity: u32) -> Ws {
    connect_runner_with_capacity_and_health(hub, machine_id, capacity, None).await
}

async fn send_heartbeat(runner: &mut Ws, id: &str, machine_id: &str, health: Value) {
    send_json(
        runner,
        &json!({
            "id": id,
            "method": "runner.heartbeat",
            "params": {
                "machineId": machine_id,
                "capabilities": {"hostHealth": health}
            }
        }),
    )
    .await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .expect("runner.heartbeat response");
    assert_eq!(resp["result"]["ok"], true, "{resp}");
}

async fn runner_send_event(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    send_json(runner, &event_frame(id, events)).await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

async fn recv_event(client_ws: &mut Ws, event_type: &str) -> Value {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(
            !remaining.is_zero(),
            "timed out waiting for hub.event {event_type}"
        );
        let frame = recv_json(client_ws, remaining)
            .await
            .unwrap_or_else(|| panic!("connection closed while waiting for {event_type}"));
        if frame["method"] == "hub.event"
            && frame["params"]["event"]["payload"]["type"] == event_type
        {
            return frame["params"]["event"].clone();
        }
    }
}

async fn recv_prompt_command(runner: &mut Ws) -> Value {
    let frame = recv_until_method(runner, "hub.command.prompt", WAIT)
        .await
        .expect("runner receives hub.command.prompt");
    frame["params"].clone()
}

#[tokio::test]
async fn full_machine_keeps_the_prompt_queued_with_a_capacity_wait() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping full_machine_keeps_the_prompt_queued_with_a_capacity_wait: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let a = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let b = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let a_id = a["id"].as_str().unwrap().to_string();
    let b_id = b["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner_with_capacity(&hub, "m1", 1).await;
    let mut a_ws = connect_subscribed_client(&hub, &a_id).await;
    let mut b_ws = connect_subscribed_client(&hub, &b_id).await;

    // A takes the only slot.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a_id}/prompt"),
        json!({"prompt": "first", "commandId": "cmd-a", "clientMessageId": "cm-a"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "dispatched", "{body}");
    let prompt_a = recv_prompt_command(&mut runner).await;
    assert_eq!(prompt_a["clientMessageId"], "cm-a");
    let turn_a = prompt_a["turnId"].as_str().expect("turnId").to_string();
    // A is only dispatched, not started yet: the hub must not expose a work
    // clock before `turn.started`.
    let (status, detail) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{detail}");
    assert_eq!(
        detail["session"]["activeTurnStatus"], "starting",
        "{detail}"
    );
    assert!(
        detail["session"]["activeTurnStartedAt"].is_null(),
        "{detail}"
    );

    // The runner starts A.
    runner_send_event(
        &mut runner,
        "a-start",
        vec![turn_started(
            "evt-a-start",
            &a_id,
            &turn_a,
            1_700_000_000_000,
        )],
    )
    .await;
    let _started_a = recv_event(&mut a_ws, "turn.started").await;

    // B has nowhere to run: it stays queued and says why.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{b_id}/prompt"),
        json!({"prompt": "second", "commandId": "cmd-b", "clientMessageId": "cm-b"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    let _queued_b = recv_event(&mut b_ws, "prompt.queued").await;
    let wait = recv_event(&mut b_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["waiting"], true, "{wait}");
    assert_eq!(wait["payload"]["reason"], "machine_capacity", "{wait}");
    assert_eq!(wait["payload"]["machineBusy"], 1, "{wait}");
    assert_eq!(wait["payload"]["machineCapacity"], 1, "{wait}");
    // Nothing was handed to the runner for B while the slot was busy.
    assert!(
        recv_json(&mut runner, Duration::from_millis(250))
            .await
            .is_none(),
        "the runner must not receive a prompt the hub could not admit"
    );
    let (_, b_detail) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{b_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(b_detail["session"]["thinking"], false, "{b_detail}");
    assert!(b_detail["session"]["activeTurnId"].is_null(), "{b_detail}");
    assert!(
        b_detail["session"]["activeTurnStartedAt"].is_null(),
        "{b_detail}"
    );

    // A ends: the freed slot admits B; the wait clears and B is dispatched.
    runner_send_event(
        &mut runner,
        "a-end",
        vec![turn_ended("evt-a-end", &a_id, &turn_a, 1_700_000_000_100)],
    )
    .await;
    let prompt_b = recv_prompt_command(&mut runner).await;
    assert_eq!(prompt_b["clientMessageId"], "cm-b");
    let turn_b = prompt_b["turnId"].as_str().expect("turnId").to_string();
    let wait = recv_event(&mut b_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["waiting"], false, "{wait}");

    runner_send_event(
        &mut runner,
        "b-start",
        vec![turn_started(
            "evt-b-start",
            &b_id,
            &turn_b,
            1_700_000_000_200,
        )],
    )
    .await;
    let _started_b = recv_event(&mut b_ws, "turn.started").await;
    let (_, b_detail) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{b_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(
        b_detail["session"]["activeTurnStatus"], "running",
        "{b_detail}"
    );
    assert_eq!(
        b_detail["session"]["activeTurnStartedAt"], 1_700_000_000_200i64,
        "{b_detail}"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn free_slot_prefers_an_interactive_prompt_to_a_queued_task_prompt() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping free_slot_prefers_an_interactive_prompt_to_a_queued_task_prompt: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let busy = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let task = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let user = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let busy_id = busy["id"].as_str().unwrap().to_string();
    let task_id = task["id"].as_str().unwrap().to_string();
    let user_id = user["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner_with_capacity(&hub, "m1", 1).await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{busy_id}/prompt"),
        json!({"prompt": "hold the slot", "commandId": "cmd-busy", "clientMessageId": "cm-busy"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    let busy_prompt = recv_prompt_command(&mut runner).await;
    let busy_turn = busy_prompt["turnId"].as_str().expect("turnId").to_string();
    runner_send_event(
        &mut runner,
        "busy-start",
        vec![turn_started(
            "evt-busy-start",
            &busy_id,
            &busy_turn,
            1_700_000_000_000,
        )],
    )
    .await;

    // The task prompt queues first, the interactive prompt second.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{task_id}/prompt"),
        json!({"prompt": "task", "commandId": "cmd-task", "clientMessageId": "berry-task:t1:1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{user_id}/prompt"),
        json!({"prompt": "user", "commandId": "cmd-user", "clientMessageId": "cm-user"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");

    runner_send_event(
        &mut runner,
        "busy-end",
        vec![turn_ended(
            "evt-busy-end",
            &busy_id,
            &busy_turn,
            1_700_000_000_100,
        )],
    )
    .await;
    let next = recv_prompt_command(&mut runner).await;
    assert_eq!(
        next["clientMessageId"], "cm-user",
        "interactive prompt must go before the older scheduled task: {next}"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn host_pressure_trims_capacity_and_heartbeat_restores_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping host_pressure_trims_capacity_and_heartbeat_restores_it: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let a = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let b = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let a_id = a["id"].as_str().unwrap().to_string();
    let b_id = b["id"].as_str().unwrap().to_string();

    // Capacity 2, but the host reports 96% CPU: effective capacity is 1.
    let mut runner = connect_runner_with_capacity_and_health(
        &hub,
        "m1",
        2,
        Some(json!({
            "capturedAt": 1_700_000_000_000i64,
            "cpuPercent": 96.0,
            "memoryPercent": 40.0,
            "load1": 1.0,
            "cpuCores": 8
        })),
    )
    .await;
    let mut b_ws = connect_subscribed_client(&hub, &b_id).await;

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a_id}/prompt"),
        json!({"prompt": "first", "commandId": "cmd-pa", "clientMessageId": "cm-pa"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "dispatched", "{body}");
    let prompt_a = recv_prompt_command(&mut runner).await;
    assert_eq!(prompt_a["clientMessageId"], "cm-pa");

    // The second prompt queues: the pressure-trimmed single slot is busy.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{b_id}/prompt"),
        json!({"prompt": "second", "commandId": "cmd-pb", "clientMessageId": "cm-pb"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    let _queued = recv_event(&mut b_ws, "prompt.queued").await;
    let wait = recv_event(&mut b_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["reason"], "machine_capacity", "{wait}");
    assert_eq!(wait["payload"]["machineBusy"], 1, "{wait}");
    assert_eq!(wait["payload"]["machineCapacity"], 1, "{wait}");
    let job = db
        .store
        .find_turn_job_by_prompt(&b_id, "cm-pb")
        .await
        .expect("ledger lookup")
        .expect("ledger job");
    assert_eq!(
        job.state,
        TurnJobState::Queued {
            blocked_by: BlockedBy::MachinePressure
        }
    );
    assert!(
        recv_json(&mut runner, Duration::from_millis(250))
            .await
            .is_none(),
        "host pressure must keep the second prompt with the hub"
    );

    // The host cools down; the heartbeat restores both slots and admission
    // hands the waiting prompt over without any turn ending.
    send_heartbeat(
        &mut runner,
        "hb-cool",
        "m1",
        json!({
            "capturedAt": 1_700_000_000_015i64,
            "cpuPercent": 12.0,
            "memoryPercent": 35.0,
            "load1": 0.6,
            "cpuCores": 8
        }),
    )
    .await;
    let prompt_b = recv_prompt_command(&mut runner).await;
    assert_eq!(prompt_b["clientMessageId"], "cm-pb");
    let wait = recv_event(&mut b_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["waiting"], false, "{wait}");

    db.cleanup().await;
}

#[tokio::test]
async fn ledger_in_flight_job_occupies_the_slot_without_an_active_turn_mirror() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping ledger_in_flight_job_occupies_the_slot_without_an_active_turn_mirror: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let holder = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let waiter = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let holder_id = holder["id"].as_str().unwrap().to_string();
    let waiter_id = waiter["id"].as_str().unwrap().to_string();
    // The runner connects before the durable lease is created: a hello with
    // no reported turns intentionally reconciles stale in-flight jobs, and
    // this test is about the admission slot count afterwards.
    let mut runner = connect_runner_with_capacity(&hub, "m1", 1).await;

    // A durable lease exists for the holder session (as after a hub restart
    // or before its mirror is rebuilt), with no entry in active_turns.
    let fake = TurnJob::queued(
        "job_fake_slot",
        &holder_id,
        Some("msg-fake".to_string()),
        TurnJobClass::Interactive,
        1_700_000_000_000,
        BlockedBy::PriorityWait,
    );
    db.store
        .insert_turn_job(&fake, 1_700_000_000_000)
        .await
        .unwrap();
    let offer = db
        .store
        .apply_turn_job_command(
            &fake.job_id,
            &TurnJobCommand {
                job_id: fake.job_id.clone(),
                expected_revision: 0,
                expected_attempt: 0,
                lease_id: None,
                action: TurnJobAction::Offer {
                    lease_id: "lease_fake".into(),
                    turn_id: "turn_fake".into(),
                    lease_ttl_ms: 30_000,
                    conn_id: None,
                },
            },
            1_700_000_000_001,
        )
        .await
        .unwrap();
    assert!(offer.accepted);
    assert!(
        hub.state.active_turns.read().await.is_empty(),
        "the test needs no in-memory active turn"
    );

    let mut waiter_ws = connect_subscribed_client(&hub, &waiter_id).await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{waiter_id}/prompt"),
        json!({"prompt": "slot check", "commandId": "cmd-slot", "clientMessageId": "cm-slot"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    let _queued = recv_event(&mut waiter_ws, "prompt.queued").await;
    let wait = recv_event(&mut waiter_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["reason"], "machine_capacity", "{wait}");
    assert_eq!(wait["payload"]["machineBusy"], 1, "{wait}");
    assert_eq!(wait["payload"]["machineCapacity"], 1, "{wait}");
    assert!(
        recv_json(&mut runner, Duration::from_millis(250))
            .await
            .is_none(),
        "the ledger lease must keep the prompt with the hub"
    );
    db.cleanup().await;
}

#[tokio::test]
async fn reserved_last_slot_admits_interactive_before_queued_background() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping reserved_last_slot_admits_interactive_before_queued_background: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let task_a = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let task_b = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let user = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let task_a_id = task_a["id"].as_str().unwrap().to_string();
    let task_b_id = task_b["id"].as_str().unwrap().to_string();
    let user_id = user["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner_with_capacity(&hub, "m1", 2).await;

    // First background prompt takes slot 1 of 2.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{task_a_id}/prompt"),
        json!({"prompt": "task a", "commandId": "cmd-ta", "clientMessageId": "berry-task:t1:1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "dispatched", "{body}");
    let prompt_a = recv_prompt_command(&mut runner).await;
    assert_eq!(prompt_a["clientMessageId"], "berry-task:t1:1");
    let turn_a = prompt_a["turnId"].as_str().expect("turnId").to_string();

    // The second background prompt may not take the reserved last slot yet.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{task_b_id}/prompt"),
        json!({"prompt": "task b", "commandId": "cmd-tb", "clientMessageId": "berry-task:t2:1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    assert!(
        recv_json(&mut runner, Duration::from_millis(250))
            .await
            .is_none(),
        "background must leave the last slot for interactive work"
    );

    // A person's prompt takes the reserved slot directly.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{user_id}/prompt"),
        json!({"prompt": "user", "commandId": "cmd-user-reserve", "clientMessageId": "cm-user-reserve"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "dispatched", "{body}");
    let prompt_user = recv_prompt_command(&mut runner).await;
    assert_eq!(prompt_user["clientMessageId"], "cm-user-reserve");
    let turn_user = prompt_user["turnId"].as_str().expect("turnId").to_string();

    // The interactive turn ends: background still waits out the short reserve
    // grace because a slot stays open for the next interactive prompt.
    runner_send_event(
        &mut runner,
        "end-user",
        vec![turn_ended(
            "evt-end-user",
            &user_id,
            &turn_user,
            1_700_000_000_500,
        )],
    )
    .await;
    assert!(
        recv_json(&mut runner, Duration::from_millis(250))
            .await
            .is_none(),
        "background waits for reserve grace before taking the last slot"
    );

    // When the other slot frees, background can take the first of two slots.
    runner_send_event(
        &mut runner,
        "end-task-a",
        vec![turn_ended(
            "evt-end-task-a",
            &task_a_id,
            &turn_a,
            1_700_000_000_600,
        )],
    )
    .await;
    let prompt_b = recv_prompt_command(&mut runner).await;
    assert_eq!(prompt_b["clientMessageId"], "berry-task:t2:1");

    db.cleanup().await;
}

#[tokio::test]
async fn machine_capacity_is_isolated_per_machine() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping machine_capacity_is_isolated_per_machine: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let first = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let other = create_session(&client, &hub, json!({"machineId": "m2"})).await;
    let blocked = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let first_id = first["id"].as_str().unwrap().to_string();
    let other_id = other["id"].as_str().unwrap().to_string();
    let blocked_id = blocked["id"].as_str().unwrap().to_string();

    let mut runner_m1 = connect_runner_with_capacity(&hub, "m1", 1).await;
    let mut runner_m2 = connect_runner_with_capacity(&hub, "m2", 1).await;

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{first_id}/prompt"),
        json!({"prompt": "m1 busy", "commandId": "cmd-iso-1", "clientMessageId": "cm-iso-1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!((status, body["state"].as_str()), (202, Some("dispatched")));
    assert_eq!(
        recv_prompt_command(&mut runner_m1).await["clientMessageId"],
        "cm-iso-1"
    );

    // m1 is full, but m2's free slot still admits its own prompt.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{other_id}/prompt"),
        json!({"prompt": "m2 free", "commandId": "cmd-iso-2", "clientMessageId": "cm-iso-2"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!((status, body["state"].as_str()), (202, Some("dispatched")));
    assert_eq!(
        recv_prompt_command(&mut runner_m2).await["clientMessageId"],
        "cm-iso-2"
    );

    // A second prompt for m1 queues even though m2 has its own slot occupied.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{blocked_id}/prompt"),
        json!({"prompt": "m1 wait", "commandId": "cmd-iso-3", "clientMessageId": "cm-iso-3"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!((status, body["state"].as_str()), (202, Some("queued")));
    assert!(
        recv_json(&mut runner_m1, Duration::from_millis(200))
            .await
            .is_none()
    );
    db.cleanup().await;
}

#[tokio::test]
async fn ledger_running_job_blocks_a_second_prompt_and_reports_agent_turn_wait() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping ledger_running_job_blocks_a_second_prompt_and_reports_agent_turn_wait: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner_with_capacity(&hub, "m1", 2).await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // A durable Running job owns this session, but the in-memory mirror has
    // no active turn (e.g. a hub restarted before hydration).
    let fake = TurnJob::queued(
        "job_fake_running",
        &session_id,
        Some("msg-fake-running".to_string()),
        TurnJobClass::Interactive,
        1_700_000_000_000,
        BlockedBy::PriorityWait,
    );
    db.store
        .insert_turn_job(&fake, 1_700_000_000_000)
        .await
        .unwrap();
    let mut current = fake.clone();
    for (action, at) in [
        (
            TurnJobAction::Offer {
                lease_id: "lease_fake".into(),
                turn_id: "turn_fake".into(),
                lease_ttl_ms: 30_000,
                conn_id: None,
            },
            1_700_000_000_001,
        ),
        (TurnJobAction::Accept, 1_700_000_000_002),
        (TurnJobAction::Start, 1_700_000_000_005),
    ] {
        let lease = current.state.lease_id().map(str::to_string);
        let decision = db
            .store
            .apply_turn_job_command(
                &fake.job_id,
                &TurnJobCommand {
                    job_id: fake.job_id.clone(),
                    expected_revision: current.revision,
                    expected_attempt: current.attempt,
                    lease_id: lease,
                    action,
                },
                at,
            )
            .await
            .unwrap();
        assert!(decision.accepted, "{decision:?}");
        current = decision.job;
    }
    assert!(
        hub.state.active_turns.read().await.is_empty(),
        "no active-turn mirror entry"
    );

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "second", "commandId": "cmd-second", "clientMessageId": "cm-second"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    let _queued = recv_event(&mut client_ws, "prompt.queued").await;
    let wait = recv_event(&mut client_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["reason"], "agent_turn", "{wait}");
    assert_eq!(
        wait["payload"]["turnStartedAt"], 1_700_000_000_005i64,
        "{wait}"
    );
    assert!(
        recv_json(&mut runner, Duration::from_millis(200))
            .await
            .is_none(),
        "the ledger single-flight must keep the second prompt queued"
    );
    db.cleanup().await;
}
