//! C-04 on the Rust hub: a prompt the agent took says when that happened, a
//! prompt left with no queue row is said `lost` and can be cancelled where it
//! lies, and a page can ask what became of prompts it still holds.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch};
use berry_store::NewMessage;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

/// How long a round trip through the hub may take. Ten seconds, not two: under the whole
/// workspace's tests (and whatever else the machine builds) six of these waits exceeded two
/// seconds on 2026-12-30 and the suite passed alone — a slow machine is not a wrong hub.
const WAIT: Duration = Duration::from_secs(10);
const T1: i64 = 1_700_000_000_000;
const T2: i64 = 1_700_000_000_500;

fn turn_started(event_id: &str, session_id: &str, turn_id: &str, at: i64) -> BerryEvent {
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
    ev.timestamp = at;
    ev
}

fn turn_ended(event_id: &str, session_id: &str, turn_id: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "completed".to_string(),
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
    ev.timestamp = T1 + 100;
    ev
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

async fn get_messages(client: &Client, hub: &Hub, session_id: &str) -> Vec<Value> {
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/messages")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET messages");
    assert_eq!(resp.status().as_u16(), 200);
    let body: Value = resp.json().await.expect("messages JSON");
    body["messages"].as_array().cloned().unwrap_or_default()
}

async fn row_of(client: &Client, hub: &Hub, session_id: &str, id: &str) -> Value {
    get_messages(client, hub, session_id)
        .await
        .into_iter()
        .find(|m| m["id"] == id)
        .unwrap_or_else(|| panic!("message {id} is not projected"))
}

/// The hub notes a taken prompt right after it has answered the runner, so a
/// page that reads the row the moment `turn.started` came out may still see
/// it un-taken: wait for the fact.
async fn wait_invoked(client: &Client, hub: &Hub, session_id: &str, id: &str) -> i64 {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let row = row_of(client, hub, session_id, id).await;
        if let Some(at) = row["invokedAt"].as_i64() {
            return at;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "prompt {id} was never noted as taken: {row}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Send a `runner.event` batch from the fake runner and wait for its response.
async fn runner_send_event(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    send_json(
        runner,
        &json!({"id": id, "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

/// Wait for the next `hub.event` frame carrying `event_type`.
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

async fn cancel(client: &Client, hub: &Hub, session_id: &str, id: &str) -> (u16, Value) {
    post_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/queue/{id}/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await
}

async fn states(client: &Client, hub: &Hub, session_id: &str, local_ids: Value) -> Value {
    let (status, body) = post_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/messages/states"),
        json!({"localIds": local_ids}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "message states: {body}");
    body
}

async fn send_prompt(client: &Client, hub: &Hub, session_id: &str, id: &str) -> (u16, Value) {
    post_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": format!("prompt {id}"), "commandId": format!("cmd-{id}"), "clientMessageId": id}),
        Some(CLIENT_TOKEN),
    )
    .await
}

fn left_behind(session_id: &str, id: &str, seq: i64) -> NewMessage {
    NewMessage {
        id: id.to_string(),
        session_id: session_id.to_string(),
        seq,
        local_id: Some(id.to_string()),
        role: Some("user".to_string()),
        content: json!({ "type": "text", "text": format!("prompt {id}") }),
        created_at: 1_600_000_000_000 + seq,
    }
}

#[tokio::test]
async fn a_taken_prompt_says_when_the_agent_took_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // Dispatched straight away: taken only once the runner starts the turn.
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-a").await;
    assert_eq!(status, 202, "prompt A: {body}");
    assert_eq!(body["state"], "dispatched");
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some()
    );
    let row = row_of(&client, &hub, &session_id, "cm-a").await;
    assert_eq!(row["deliveryState"], "dispatched");
    assert!(row["invokedAt"].is_null(), "{row}");

    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1", T1)],
    )
    .await;
    recv_event(&mut client_ws, "turn.started").await;
    assert_eq!(wait_invoked(&client, &hub, &session_id, "cm-a").await, T1);
    let row = row_of(&client, &hub, &session_id, "cm-a").await;
    assert_eq!(row["deliveryState"], "dispatched");

    // A taken prompt is not queued any more.
    let (status, body) = cancel(&client, &hub, &session_id, "cm-a").await;
    assert_eq!(status, 409, "cancel taken: {body}");
    assert_eq!(body["error"]["code"], "not_queued");

    // Queued behind the turn, dispatched when it ends, taken when the next
    // turn starts.
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-b").await;
    assert_eq!(status, 202, "prompt B: {body}");
    assert_eq!(body["state"], "queued");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;
    let row = row_of(&client, &hub, &session_id, "cm-b").await;
    assert_eq!(row["deliveryState"], "queued");
    assert!(row["invokedAt"].is_null(), "{row}");

    runner_send_event(
        &mut runner,
        "e-end-1",
        vec![turn_ended("evt-end-1", &session_id, "turn_1")],
    )
    .await;
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some(),
        "prompt B dispatched after turn 1"
    );
    let _ = recv_event(&mut client_ws, "prompt.consumed").await;
    let row = row_of(&client, &hub, &session_id, "cm-b").await;
    assert_eq!(row["deliveryState"], "dispatched");
    assert!(
        row["invokedAt"].is_null(),
        "handed over is not taken: {row}"
    );

    runner_send_event(
        &mut runner,
        "e-start-2",
        vec![turn_started("evt-start-2", &session_id, "turn_2", T2)],
    )
    .await;
    recv_event(&mut client_ws, "turn.started").await;
    assert_eq!(wait_invoked(&client, &hub, &session_id, "cm-b").await, T2);

    // A page holding both asks what became of them.
    let body = states(
        &client,
        &hub,
        &session_id,
        json!(["cm-a", "cm-b", "cm-nope"]),
    )
    .await;
    let mut seen: Vec<(String, Value, Value)> = body["states"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["localId"].as_str().unwrap().to_string(),
                s["invokedAt"].clone(),
                s["deliveryState"].clone(),
            )
        })
        .collect();
    seen.sort_by(|a, b| a.0.cmp(&b.0));
    // Each answer names the row's own place, for a page to show a handed-over
    // prompt at.
    assert!(
        body["states"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["createdAt"].as_i64().unwrap_or(0) > 0),
        "{}",
        body["states"]
    );
    assert_eq!(
        seen,
        vec![
            ("cm-a".to_string(), json!(T1), json!("dispatched")),
            ("cm-b".to_string(), json!(T2), json!("dispatched")),
        ]
    );

    // The states route is the session owner's to ask.
    let (status, _) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/messages/states"),
        json!({"localIds": ["cm-a"]}),
        None,
    )
    .await;
    assert_eq!(status, 401, "message states without a token");
    db.cleanup().await;
}

#[tokio::test]
async fn a_prompt_left_behind_is_cancelled_where_it_lies() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let store = &hub.state.store;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // What an import leaves when the old hub still held the prompts, and what
    // a dispatch cut short leaves.
    for (id, seq) in [("cm-left", 1), ("cm-gone", 2), ("cm-taken", 3)] {
        store
            .insert_message(left_behind(&session_id, id, seq))
            .await
            .unwrap();
    }
    store
        .mark_message_invoked(&session_id, "cm-taken", 123)
        .await
        .unwrap();
    store
        .set_message_delivery_state(&session_id, "cm-gone", "dispatched")
        .await
        .unwrap();
    let mut agent_row = left_behind(&session_id, "a-1", 4);
    agent_row.local_id = None;
    agent_row.role = Some("assistant".to_string());
    store.insert_message(agent_row).await.unwrap();

    // The pass at start says which prompts will never run here (its own first
    // pass may have run before the rows were here, so run it again).
    assert!(
        berry_hub::queue::sweep_leftover_prompts(&hub.state)
            .await
            .unwrap()
            <= 1
    );
    let body = states(
        &client,
        &hub,
        &session_id,
        json!(["cm-left", "cm-gone", "cm-taken", "a-1", "cm-nope"]),
    )
    .await;
    let mut seen: Vec<(String, Value)> = body["states"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            (
                s["localId"].as_str().unwrap().to_string(),
                s["deliveryState"].clone(),
            )
        })
        .collect();
    seen.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(
        seen,
        vec![
            // The agent's own row is found by its row id, and is no one's prompt.
            ("a-1".to_string(), json!("queued")),
            ("cm-gone".to_string(), json!("dispatched")),
            ("cm-left".to_string(), json!("lost")),
            ("cm-taken".to_string(), json!("queued")),
        ]
    );

    // "Cancel this message" ends in an answer for both, each with its event.
    for id in ["cm-left", "cm-gone"] {
        let (status, body) = cancel(&client, &hub, &session_id, id).await;
        assert_eq!(status, 200, "cancel {id}: {body}");
        assert_eq!(body["state"], "cancelled");
        let event = recv_event(&mut client_ws, "prompt.cancelled").await;
        assert_eq!(event["payload"]["clientMessageId"], id);
        let row = row_of(&client, &hub, &session_id, id).await;
        assert_eq!(row["deliveryState"], "cancelled");
        assert!(row["invokedAt"].is_null(), "{row}");
    }

    // A taken prompt was never the hub's to cancel; an unknown id is not there.
    let (status, body) = cancel(&client, &hub, &session_id, "cm-taken").await;
    assert_eq!(status, 409, "cancel taken: {body}");
    assert_eq!(body["error"]["code"], "not_queued");
    let (status, body) = cancel(&client, &hub, &session_id, "cm-nope").await;
    assert_eq!(status, 404, "cancel unknown: {body}");
    assert_eq!(body["error"]["code"], "queued_prompt_not_found");
    assert!(
        recv_json(&mut client_ws, Duration::from_millis(300))
            .await
            .is_none(),
        "nothing cancelled that was not left behind"
    );
    db.cleanup().await;
}

#[tokio::test]
async fn a_prompt_the_runner_went_with_before_the_agent_began_is_handed_out_again() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // The prompt is handed out and the runner goes before the agent begins:
    // no turn was ever started, so nothing in the session's record says a
    // word about it. It would have stayed `dispatched` for ever.
    let mut runner = connect_runner(&hub, "m1").await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-a").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some()
    );
    drop(runner);
    // One left the same way two days ago is left where it lies.
    let two_days_ago = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
        - 2 * 24 * 60 * 60 * 1000;
    let mut old = left_behind(&session_id, "cm-old", 2);
    old.created_at = two_days_ago;
    db.store
        .insert_message_with_delivery(old, None, Some("dispatched"))
        .await
        .expect("the old prompt");

    // The runner that comes back is handed the prompt again, as it was
    // posted, and the page hears it go back to the queue.
    let (mut runner, _) = connect_runner_running(&hub, "m1", &session_id, json!([]), false).await;
    let again = recv_until_method(
        &mut runner,
        "hub.command.prompt",
        Duration::from_secs(berry_hub::queue::RUNNER_TURNS_SETTLE_DELAY_SECS) + WAIT,
    )
    .await
    .expect("prompt A is handed out again");
    assert_eq!(again["params"]["clientMessageId"], "cm-a", "{again}");
    assert_eq!(again["params"]["prompt"], "prompt cm-a", "{again}");
    let requeued = recv_event(&mut client_ws, "prompt.requeued").await;
    assert_eq!(requeued["payload"]["clientMessageId"], "cm-a");
    assert_eq!(requeued["payload"]["reason"], "runner_restarted");
    let consumed = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed["payload"]["clientMessageId"], "cm-a");
    assert_eq!(
        row_of(&client, &hub, &session_id, "cm-a").await["deliveryState"],
        "dispatched",
        "prompt A is out once more"
    );
    assert_eq!(
        row_of(&client, &hub, &session_id, "cm-old").await["deliveryState"],
        "dispatched",
        "a prompt no agent took two days ago is left where it lies"
    );
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_none(),
        "only prompt A is handed out again"
    );
    db.cleanup().await;
}

#[tokio::test]
async fn the_first_pass_at_start_says_which_prompts_will_never_run() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    // A row the previous hub left, with no queue row to dispatch it from.
    let sid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let store = &db.store;
    store
        .create_session(berry_store::NewSession {
            id: Some(sid.to_string()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    store
        .insert_message(left_behind(sid, "cm-old", 1))
        .await
        .unwrap();

    // Kept alive while its first pass runs.
    let _hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let mut left = None;
    for _ in 0..50 {
        left = store.get_message(sid, "cm-old").await.unwrap();
        if left.as_ref().unwrap().delivery_state == "lost" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(
        left.unwrap().delivery_state,
        "lost",
        "the pass at start must have said it"
    );
    db.cleanup().await;
}

/// Connect a runner and send its hello, returning once the hub answered.
/// The hub reconciles the reported turns and dispatches the session's queue
/// after that answer, so what it tracks is read afterwards.
async fn hello_runner(hub: &Hub, machine_id: &str, running: Value) -> Ws {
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
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"test": true},
                "namespace": "default",
                "activeTurns": running,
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

/// Connect a runner that says which turns it is still running, and wait for
/// the hub's post-hello reconciliation to settle to `tracked`: a turn is
/// tracked for the session (`true`) or none is (`false`).
async fn connect_runner_running(
    hub: &Hub,
    machine_id: &str,
    session_id: &str,
    running: Value,
    tracked: bool,
) -> (Ws, Value) {
    let ws = hello_runner(hub, machine_id, running).await;
    let mut active = None;
    for _ in 0..100 {
        active = berry_hub::queue::active_turn(&hub.state, session_id).await;
        if active.is_some() == tracked {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(active.is_some(), tracked, "post-hello active turn state");
    (ws, json!(active.map(|t| t.turn_id)))
}

#[tokio::test]
async fn a_runner_that_reports_its_running_turn_keeps_the_queue_waiting() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();

    // Prompt A is dispatched and its turn starts; prompt B queues behind it.
    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-a").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some()
    );
    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1", T1)],
    )
    .await;
    recv_event(&mut client_ws, "turn.started").await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-b").await;
    assert_eq!((status, body["state"].clone()), (202, json!("queued")));
    let _ = recv_event(&mut client_ws, "prompt.queued").await;

    // The connection drops with the turn still running on the runner (a
    // runner that keeps its turns across a reconnect). The hub has meanwhile
    // forgotten nothing; the new connection reports the turn, and the queue
    // keeps waiting behind it.
    drop(runner);
    let (mut runner, seen) = connect_runner_running(
        &hub,
        "m1",
        &session_id,
        json!([{"sessionId": session_id, "turnId": "turn_1", "startedAtMs": T1}]),
        true,
    )
    .await;
    assert_eq!(seen, json!("turn_1"), "the reported turn is the active one");
    assert!(
        recv_until_method(
            &mut runner,
            "hub.command.prompt",
            Duration::from_millis(400)
        )
        .await
        .is_none(),
        "prompt B must wait behind the turn the runner still runs"
    );
    // A prompt posted now queues too, the session being busy.
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-c").await;
    assert_eq!((status, body["state"].clone()), (202, json!("queued")));
    let _ = recv_event(&mut client_ws, "prompt.queued").await;

    // The turn ends: the queue goes on as if nothing happened.
    runner_send_event(
        &mut runner,
        "e-end-1",
        vec![turn_ended("evt-end-1", &session_id, "turn_1")],
    )
    .await;
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt B dispatched after the reported turn ended");
    assert_eq!(cmd["params"]["commandId"], "cmd-cm-b");
    let _ = recv_event(&mut client_ws, "prompt.consumed").await;

    // A runner that reports nothing gets the old treatment: what the hub
    // tracked for its sessions is cleared, and the queue head goes out with
    // the turn identity the hub itself assigned it — the active placeholder
    // already carries that id before the runner's first event.
    drop(runner);
    let mut runner = hello_runner(&hub, "m1", json!(null)).await;
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt C dispatched on a hello that reports no turn");
    assert_eq!(cmd["params"]["commandId"], "cmd-cm-c");
    let dispatched_turn = cmd["params"]["turnId"].as_str().expect("hub turnId");
    let mut active = None;
    for _ in 0..100 {
        active = berry_hub::queue::active_turn(&hub.state, &session_id).await;
        if active.as_ref().and_then(|t| t.turn_id.as_deref()) == Some(dispatched_turn) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        active.and_then(|t| t.turn_id).as_deref(),
        Some(dispatched_turn),
        "the active turn is the one the hub assigned prompt C"
    );
    assert_eq!(
        cmd["params"]["turnNumber"].as_u64(),
        Some(
            dispatched_turn
                .strip_prefix("turn_")
                .and_then(|n| n.parse::<u64>().ok())
                .expect("turn_<n>")
        ),
        "the number and the identity are one"
    );

    // A runner speaks for its own sessions only.
    drop(runner);
    let (_other, seen) = connect_runner_running(
        &hub,
        "m1",
        &session_id,
        json!([{"sessionId": "sess-not-mine", "turnId": "turn_x", "startedAtMs": T1}]),
        false,
    )
    .await;
    assert_eq!(seen, json!(null), "{seen}");
    db.cleanup().await;
}

#[tokio::test]
async fn a_turn_the_hub_hears_of_only_now_still_says_when_its_prompt_was_taken() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();

    // The prompt goes out, and the hub hears nothing more of it: it went
    // away before the turn's start reached it, and forgot what it tracked.
    let mut runner = connect_runner(&hub, "m1").await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-a").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some()
    );
    drop(runner);
    for _ in 0..100 {
        if berry_hub::queue::active_turn(&hub.state, &session_id)
            .await
            .is_none()
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        berry_hub::queue::active_turn(&hub.state, &session_id)
            .await
            .is_none(),
        "the hub forgot the turn it tracked"
    );

    // Back, the runner says which turn it runs and which message that turn
    // is; the turn's start, heard only now, notes when the agent took it.
    let (mut runner, seen) = connect_runner_running(
        &hub,
        "m1",
        &session_id,
        json!([{
            "sessionId": session_id,
            "turnId": "turn_1",
            "startedAtMs": T1,
            "promptMessageId": "cm-a"
        }]),
        true,
    )
    .await;
    assert_eq!(seen, json!("turn_1"));
    runner_send_event(
        &mut runner,
        "e-start-2",
        vec![turn_started("evt-start-2", &session_id, "turn_1", T1)],
    )
    .await;
    let invoked_at = wait_invoked(&client, &hub, &session_id, "cm-a").await;
    assert_eq!(
        invoked_at, T1,
        "taken when the turn started, as the runner says"
    );
    // Taken, so not a prompt to cancel any more.
    let (status, body) = cancel(&client, &hub, &session_id, "cm-a").await;
    assert_eq!(
        (status, body["error"]["code"].clone()),
        (409, json!("not_queued"))
    );
    db.cleanup().await;
}

#[tokio::test]
async fn a_turn_a_restarted_runner_left_is_ended_and_its_prompt_taken_back() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // A turn starts on prompt A, then the runner is gone without a word: its
    // turn never ends as far as the hub knows.
    let mut runner = connect_runner(&hub, "m1").await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-a").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some()
    );
    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1", T1)],
    )
    .await;
    wait_invoked(&client, &hub, &session_id, "cm-a").await;
    drop(runner);

    // Another life of the runner comes back and reports no turn. Prompt B was
    // handed out long before and never taken; prompt C is on its way to this
    // very connection, made after it arrived.
    let (mut runner, active) =
        connect_runner_running(&hub, "m1", &session_id, json!([]), false).await;
    assert!(active.is_null(), "a turn is still tracked: {active}");
    // Both were handed out a minute ago, before the runner came: only a
    // prompt less than a day old is handed out again.
    let a_minute_ago = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
        - 60_000;
    let mut left = left_behind(&session_id, "cm-b", 2);
    left.created_at = a_minute_ago;
    db.store
        .insert_message_with_delivery(left, None, Some("dispatched"))
        .await
        .expect("prompt B");
    // A task's prompt left the same way: the task sends its prompt again by
    // itself, so this one is cancelled where it lies.
    // A second after B, so B — the older — is taken back first.
    let mut task_prompt = left_behind(&session_id, "berry-task:t1:1", 4);
    task_prompt.created_at = a_minute_ago + 1_000;
    let task_prompt_id = task_prompt.id.clone();
    db.store
        .insert_message_with_delivery(task_prompt, None, Some("dispatched"))
        .await
        .expect("the task's prompt");
    let mut on_its_way = left_behind(&session_id, "cm-c", 3);
    on_its_way.created_at = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64)
        + 60_000;
    db.store
        .insert_message_with_delivery(on_its_way, None, Some("dispatched"))
        .await
        .expect("prompt C");

    // The hub waits for what happened while the two were apart, then ends
    // the turn itself and takes B back: B is a person's and nothing ever ran
    // it, so it goes back to the head of the queue and is handed out again,
    // as it was posted. A stays what the agent made of it.
    let again = recv_until_method(
        &mut runner,
        "hub.command.prompt",
        Duration::from_secs(berry_hub::queue::RUNNER_TURNS_SETTLE_DELAY_SECS) + WAIT,
    )
    .await
    .expect("prompt B is handed out again");
    assert_eq!(again["params"]["clientMessageId"], "cm-b", "{again}");
    assert_eq!(again["params"]["prompt"], "prompt cm-b", "{again}");
    let ended = recv_event(&mut client_ws, "turn.ended").await;
    assert_eq!(ended["turnId"], "turn_1");
    assert_eq!(ended["payload"]["outcome"], "failed");
    assert_eq!(ended["payload"]["error"], "runner_restarted");
    assert_eq!(ended["source"]["kind"], "hub");
    let requeued = recv_event(&mut client_ws, "prompt.requeued").await;
    assert_eq!(requeued["payload"]["clientMessageId"], "cm-b");
    assert_eq!(requeued["payload"]["reason"], "runner_restarted");
    let cancelled = recv_event(&mut client_ws, "prompt.cancelled").await;
    assert_eq!(cancelled["payload"]["clientMessageId"], task_prompt_id);
    assert_eq!(cancelled["payload"]["reason"], "runner_restarted");
    let consumed = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed["payload"]["clientMessageId"], "cm-b");
    assert_eq!(
        db.store
            .count_queued_prompts(&session_id)
            .await
            .expect("count the queue"),
        0,
        "prompt B left the queue again"
    );
    assert_eq!(
        row_of(&client, &hub, &session_id, "cm-b").await["deliveryState"],
        "dispatched",
        "prompt B is out once more, not run yet"
    );
    assert_eq!(
        row_of(&client, &hub, &session_id, &task_prompt_id).await["deliveryState"],
        "cancelled",
        "a task's prompt is cancelled where it lies"
    );
    // (The hub notes the taking as `invokedAt`; the row's state stays `dispatched`.)
    let taken = row_of(&client, &hub, &session_id, "cm-a").await;
    assert!(taken["invokedAt"].as_i64().is_some(), "prompt A: {taken}");
    assert_ne!(taken["deliveryState"], "cancelled", "prompt A: {taken}");
    assert_eq!(
        row_of(&client, &hub, &session_id, "cm-c").await["deliveryState"],
        "dispatched",
        "a prompt on its way to the new connection is not touched"
    );
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/snapshot")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET snapshot");
    let snapshot: Value = resp.json().await.expect("snapshot JSON");
    assert!(
        snapshot["state"]["activeTurn"].is_null(),
        "the session still looks mid-turn: {}",
        snapshot["state"]["activeTurn"]
    );
    // What the session waits on now is prompt B's turn — under the fresh
    // identity the hub assigned it, not the old runner's turn_1.
    let waiting = berry_hub::queue::active_turn(&hub.state, &session_id)
        .await
        .expect("the session waits on prompt B once more");
    let b_turn = again["params"]["turnId"].as_str().expect("hub turnId");
    assert_ne!(b_turn, "turn_1", "a new turn never reuses the old id");
    assert_eq!(
        waiting.turn_id.as_deref(),
        Some(b_turn),
        "the placeholder carries prompt B's own hub-assigned turn"
    );
    assert_eq!(waiting.prompt_message_id.as_deref(), Some("cm-b"));
}

#[tokio::test]
async fn a_hub_that_starts_again_keeps_the_live_turn_on_the_sessions_row() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-live").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    let turn_id = cmd["params"]["turnId"]
        .as_str()
        .expect("the hub assigned the prompt its turn id")
        .to_string();

    // The hub goes away with the turn running; its row still holds the turn.
    hub.abort();
    let again = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    // Before any runner says a word, the sessions row says the session is
    // running the turn: the list shows it thinking, not idle.
    let active = berry_hub::queue::active_turn(&again.state, &session_id)
        .await
        .expect("the live turn is hydrated from the sessions row");
    assert_eq!(active.turn_id.as_deref(), Some(turn_id.as_str()));
    assert!(!active.started, "no turn.started was heard yet");
    let resp = client
        .get(again.url(&format!("/api/v1/sessions/{session_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET session");
    let status = resp.status().as_u16();
    let detail: Value = resp.json().await.expect("session JSON");
    assert_eq!(status, 200, "session detail: {detail}");
    assert_eq!(detail["session"]["thinking"], true, "{detail}");
    assert_eq!(detail["session"]["activeTurnId"], turn_id, "{detail}");

    // The runner reconnects saying it still runs the turn; a prompt posted
    // now queues behind it instead of superseding it.
    let (mut runner, seen) = connect_runner_running(
        &again,
        "m1",
        &session_id,
        json!([{"sessionId": session_id, "turnId": turn_id, "startedAtMs": T1}]),
        true,
    )
    .await;
    assert_eq!(seen, json!(turn_id));
    let (status, body) = send_prompt(&client, &again, &session_id, "cm-live-2").await;
    assert_eq!(status, 202, "second prompt: {body}");
    assert_eq!(body["state"], "queued", "a busy session queues the prompt");

    // The turn ends: the queued prompt goes out under a fresh turn identity.
    runner_send_event(
        &mut runner,
        "e-end-live",
        vec![turn_ended("evt-end-live", &session_id, &turn_id)],
    )
    .await;
    let next = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the queued prompt dispatches after the turn ends");
    assert_eq!(next["params"]["clientMessageId"], "cm-live-2", "{next}");
    assert_ne!(next["params"]["turnId"].as_str(), Some(turn_id.as_str()));
    db.cleanup().await;
}

#[tokio::test]
async fn a_prompt_waits_for_the_runners_accepted_receipt() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-ack"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();

    async fn user_delivery_state(
        client: &Client,
        hub: &Hub,
        session_id: &str,
        id: &str,
    ) -> Option<String> {
        let resp = client
            .get(hub.url(&format!("/api/v1/sessions/{session_id}/messages?limit=20")))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET messages");
        let body: Value = resp.json().await.expect("messages json");
        body["messages"].as_array().and_then(|list| {
            list.iter()
                .find(|m| m["id"] == id || m["localId"] == id)
                .and_then(|m| m["deliveryState"].as_str().map(str::to_string))
        })
    }

    // A runner that advertises `acceptedReceipt`: the prompt's message is
    // `sent` (handed over) until the receipt arrives, then `dispatched`.
    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-ack",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true},
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello response");
    assert!(resp.get("error").is_none(), "hello failed: {resp}");

    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-gated").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt command");
    let command_id = cmd["params"]["commandId"]
        .as_str()
        .expect("commandId")
        .to_string();
    assert_eq!(
        user_delivery_state(&client, &hub, &session_id, "cm-gated")
            .await
            .as_deref(),
        Some("sent"),
        "without the receipt the message is not dispatched yet"
    );

    send_json(
        &mut runner,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": command_id, "state": "accepted"}
        }),
    )
    .await;
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        if user_delivery_state(&client, &hub, &session_id, "cm-gated")
            .await
            .as_deref()
            == Some("dispatched")
        {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the accepted receipt did not mark the message dispatched"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // The message is moved first and the ledger row after it (two writes):
    // wait for the fact rather than read the row the moment the first lands.
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let resp = client
            .get(hub.url(&format!("/api/v1/commands/{command_id}")))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET command");
        let command: Value = resp.json().await.expect("command json");
        if command["command"]["state"] == "accepted" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the accepted receipt did not settle the command: {command}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // An older runner that did not advertise the capability keeps the old
    // treatment: `dispatched` at once (no receipt will ever come).
    let old_session = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-old"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    let old_session_id = old_session.1["session"]["id"].as_str().unwrap().to_string();
    let mut old_runner = connect_runner(&hub, "m-old").await;
    let (status, body) = send_prompt(&client, &hub, &old_session_id, "cm-old").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    let _ = recv_until_method(&mut old_runner, "hub.command.prompt", WAIT)
        .await
        .expect("old runner prompt");
    assert_eq!(
        user_delivery_state(&client, &hub, &old_session_id, "cm-old")
            .await
            .as_deref(),
        Some("dispatched")
    );

    db.cleanup().await;
}

/// K3-2 tail: a prompt a capability runner never accepted (no `accepted`
/// receipt came: its message is still `sent`) goes back to the session's
/// queue the moment the connection drops — before any hello, and for a runner
/// that never comes back — and the machine's next hello dispatches it again.
/// The unstarted placeholder is dropped, not suspended or ended.
#[tokio::test]
async fn a_prompt_the_runner_never_accepted_is_requeued_at_once_when_its_connection_drops() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-drop"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-drop",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true},
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello response");
    assert!(resp.get("error").is_none(), "hello failed: {resp}");

    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-drop").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt command");
    assert_eq!(cmd["params"]["clientMessageId"], "cm-drop");
    assert_eq!(
        row_of(&client, &hub, &session_id, "cm-drop").await["deliveryState"],
        "sent",
        "without the accepted receipt the message is not dispatched yet"
    );

    // The connection goes away before the runner ever sends `accepted`.
    runner.close(None).await.ok();
    drop(runner);

    // At once (no hello, no 10 s settle): the prompt is back at the head of
    // the queue, its message says queued, the placeholder is gone.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let row = row_of(&client, &hub, &session_id, "cm-drop").await;
        let queue_body: Value = client
            .get(hub.url(&format!("/api/v1/sessions/{session_id}/queue")))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET queue")
            .json()
            .await
            .expect("queue json");
        let queued = queue_body["items"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .any(|item| item["clientMessageId"] == "cm-drop")
            })
            .unwrap_or(false);
        if row["deliveryState"] == "queued" && queued {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "prompt not requeued after the connection dropped: row={row} queue={queue_body}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let detail: Value = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET session")
        .json()
        .await
        .expect("session json");
    assert_eq!(detail["session"]["thinking"], false, "{detail}");
    assert!(detail["session"]["activeTurnId"].is_null(), "{detail}");
    let requeued = recv_event(&mut client_ws, "prompt.requeued").await;
    assert_eq!(requeued["payload"]["clientMessageId"], "cm-drop");
    assert_eq!(requeued["payload"]["reason"], "runner_disconnected");

    // Next hello: the queued head is handed out again; the accepted receipt
    // then moves its message to dispatched.
    let mut runner2 = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner2 ws");
    send_json(
        &mut runner2,
        &json!({
            "id": "h2",
            "method": "runner.hello",
            "params": {
                "machineId": "m-drop",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true},
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner2, "h2", WAIT)
        .await
        .expect("hello2 response");
    assert!(resp.get("error").is_none(), "hello2 failed: {resp}");
    let again = recv_until_method(&mut runner2, "hub.command.prompt", WAIT)
        .await
        .expect("prompt dispatched again after hello");
    assert_eq!(again["params"]["clientMessageId"], "cm-drop");
    let command_id = again["params"]["commandId"]
        .as_str()
        .expect("commandId")
        .to_string();
    send_json(
        &mut runner2,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": command_id, "state": "accepted"}
        }),
    )
    .await;
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let state = row_of(&client, &hub, &session_id, "cm-drop").await["deliveryState"].clone();
        if state == "dispatched" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "accepted receipt did not mark the message dispatched: {state}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    db.cleanup().await;
}

#[tokio::test]
async fn a_spool_drained_signal_settles_the_turns_a_restarted_runner_left() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // A turn starts on a runner that then disappears without a word.
    let mut runner = connect_runner(&hub, "m1").await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-a").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    assert!(
        recv_until_method(&mut runner, "hub.command.prompt", WAIT)
            .await
            .is_some()
    );
    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1", T1)],
    )
    .await;
    wait_invoked(&client, &hub, &session_id, "cm-a").await;
    drop(runner);
    // Drain the turn.started event the client was told.
    while let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(200)).await {
        let event = &frame["params"]["event"];
        assert!(
            event["payload"]["type"] != "turn.ended",
            "the turn ended before the new runner's hello: {frame}"
        );
    }

    // The replacement runner comes back with spoolDrained: the hub must hold
    // the unreported turn's end until the runner says its spool is empty.
    let mut runner2 = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect runner ws");
    send_json(
        &mut runner2,
        &json!({
            "id": "h2",
            "method": "runner.hello",
            "params": {
                "machineId": "m1",
                "runnerVersion": "test-runner-0.1.0",
                "capabilities": {"test": true, "spoolDrained": true},
                "namespace": "default",
                "activeTurns": [],
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner2, "h2", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");

    // Nothing ends while the replay could still carry the turn's own end.
    while let Some(frame) = recv_json(&mut client_ws, Duration::from_millis(300)).await {
        let event = &frame["params"]["event"];
        if event["payload"]["type"] == "turn.ended" {
            panic!("turn ended before runner.spool_drained: {frame}");
        }
    }

    // The spool is drained: the hub ends the turn at once (well inside the
    // fixed settle delay a runner without the capability would wait).
    send_json(
        &mut runner2,
        &json!({"method": "runner.spool_drained", "params": {}}),
    )
    .await;
    let ended = recv_event(&mut client_ws, "turn.ended").await;
    assert_eq!(ended["turnId"], "turn_1");
    assert_eq!(ended["payload"]["outcome"], "failed");
    assert_eq!(ended["payload"]["error"], "runner_restarted");
    assert_eq!(ended["source"]["kind"], "hub");
    db.cleanup().await;
}

/// A prompt can go out on a connection the moment its handle is registered —
/// before the hello's own step that clears what belonged to the connection
/// before it has run. That step used to clear the new prompt's placeholder
/// as well: the turn's `turn.started` then had no prompt to note as taken,
/// and at the runner's next start the prompt was taken for one no agent ever
/// ran, and run again (2026-12-29; seen end to end in `berry-e2e`'s
/// `hub_runner_restart_keeps_both_turns_and_their_answers`).
#[tokio::test]
async fn a_prompt_that_went_out_on_a_connections_own_hello_is_not_taken_for_never_run() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-race"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-race").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // The prompt goes out to the connection…
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-race").await;
    assert_eq!(
        (status, body["state"].clone()),
        (202, json!("dispatched")),
        "{body}"
    );
    let prompt = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    let turn_id = prompt["params"]["turnId"]
        .as_str()
        .expect("the hub numbered the turn")
        .to_string();

    // …and the hello's own step runs after it, as it does when the two
    // overlap: what went to this connection stays.
    let conn_id = hub
        .state
        .runners
        .read()
        .await
        .get("m-race")
        .expect("the connection is registered")
        .conn_id;
    berry_hub::queue::dispatch_queue_for_machine(&hub.state, "m-race", &[], conn_id).await;

    // The agent takes the prompt, and that is noted.
    runner_send_event(
        &mut runner,
        "e-start-race",
        vec![turn_started("evt-start-race", &session_id, &turn_id, T1)],
    )
    .await;
    recv_event(&mut client_ws, "turn.started").await;
    assert_eq!(
        wait_invoked(&client, &hub, &session_id, "cm-race").await,
        T1
    );

    // The turn is the connection's own, begun after its hello: the settling
    // that follows the hello (once the spool is drained) does not end it as
    // one the runner no longer runs.
    berry_hub::queue::end_turns_the_runner_no_longer_runs(
        &hub.state,
        "m-race",
        &[],
        berry_hub::state::now_ms() + 1,
        Some(conn_id),
    )
    .await;
    assert!(
        hub.state
            .active_turns
            .read()
            .await
            .contains_key(&session_id),
        "the turn is still running"
    );
    assert!(
        recv_until_method(&mut client_ws, "hub.event", Duration::from_millis(400))
            .await
            .is_none_or(|frame| frame["params"]["event"]["payload"]["type"] != "turn.ended"),
        "nothing ended the turn"
    );

    // The turn ends and the runner goes: the one that comes back finds no
    // prompt to run again.
    runner_send_event(
        &mut runner,
        "e-end-race",
        vec![turn_ended("evt-end-race", &session_id, &turn_id)],
    )
    .await;
    recv_event(&mut client_ws, "turn.ended").await;
    drop(runner);
    berry_hub::queue::end_turns_the_runner_no_longer_runs(
        &hub.state,
        "m-race",
        &[],
        berry_hub::state::now_ms() + 1,
        Some(conn_id),
    )
    .await;
    let row = row_of(&client, &hub, &session_id, "cm-race").await;
    assert_eq!(
        row["deliveryState"], "dispatched",
        "a prompt the agent ran is not handed out again: {row}"
    );
    assert!(
        recv_until_method(&mut client_ws, "hub.event", Duration::from_millis(400))
            .await
            .is_none_or(|frame| frame["params"]["event"]["payload"]["type"] != "prompt.requeued"),
        "nothing says the prompt went back to the queue"
    );
    db.cleanup().await;
}

/// Wait until `id` is back in the session's queue (its message says `queued`
/// and the queue lists it).
async fn wait_queued(client: &Client, hub: &Hub, session_id: &str, id: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let queue: Value = client
            .get(hub.url(&format!("/api/v1/sessions/{session_id}/queue")))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .expect("GET queue")
            .json()
            .await
            .expect("queue json");
        let row = row_of(client, hub, session_id, id).await;
        let listed = queue["items"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["clientMessageId"] == id));
        if listed && row["deliveryState"] == "queued" {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "prompt {id} is not back in the queue: row={row} queue={queue}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn queue_lists(client: &Client, hub: &Hub, session_id: &str, id: &str) -> bool {
    let queue: Value = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/queue")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET queue")
        .json()
        .await
        .expect("queue json");
    queue["items"]
        .as_array()
        .is_some_and(|items| items.iter().any(|item| item["clientMessageId"] == id))
}

/// Say the spool is drained as a request and wait for its answer: frames are
/// settled in the order they arrive, so the settling the signal starts is
/// over once the answer is in.
async fn drain_spool(runner: &mut Ws) {
    send_json(
        runner,
        &json!({"id": "drain-1", "method": "runner.spool_drained", "params": {}}),
    )
    .await;
    let resp = recv_response(runner, "drain-1", WAIT)
        .await
        .expect("runner.spool_drained answered");
    assert!(resp.get("error").is_none(), "{resp}");
}

/// Nothing else reaches the runner: in particular no prompt is handed out.
async fn assert_no_prompt_follows(runner: &mut Ws, said: &str) {
    assert!(
        recv_until_method(runner, "hub.command.prompt", Duration::from_millis(600))
            .await
            .is_none(),
        "{said}"
    );
}

/// Read all the client is told for a while: none of it is `event_type`.
async fn assert_client_is_not_told(client_ws: &mut Ws, event_type: &str, said: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_millis(400);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return;
        }
        let Some(frame) = recv_json(client_ws, remaining).await else {
            return;
        };
        assert!(
            !(frame["method"] == "hub.event"
                && frame["params"]["event"]["payload"]["type"] == event_type),
            "{said}: {frame}"
        );
    }
}

/// A prompt written while its machine was away waits in the queue, goes out
/// once the runner is back and has said its spool is drained, and runs once.
/// Both halves of that used to go wrong. The prompt went out on the hello
/// itself, and the settling that follows the spool signal then took it back —
/// made before the hello that handed it out, it passed for one the connection
/// before had been handed and never ran — and with the first run's end the
/// copy put back went out: the same prompt ran a second time (2026-12-29,
/// seen end to end against the built hub and runner).
#[tokio::test]
async fn a_prompt_queued_while_the_machine_was_away_runs_once() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-away"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // Nothing is connected for the machine: the prompt waits.
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-away").await;
    assert_eq!(
        (status, body["state"].clone()),
        (202, json!("queued")),
        "{body}"
    );
    let queued = recv_event(&mut client_ws, "prompt.queued").await;
    assert_eq!(queued["payload"]["clientMessageId"], "cm-away");

    // The runner comes back. It is handed nothing until it has said its spool
    // is drained…
    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-away",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true, "spoolDrained": true},
                "namespace": "default",
                "activeTurns": []
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello response");
    assert!(resp.get("error").is_none(), "hello failed: {resp}");
    assert_no_prompt_follows(
        &mut runner,
        "a prompt was handed out before the runner said its spool is drained",
    )
    .await;
    // …and a prompt written meanwhile waits the same way.
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-away-2").await;
    assert_eq!(
        (status, body["state"].clone()),
        (202, json!("queued")),
        "{body}"
    );
    let queued = recv_event(&mut client_ws, "prompt.queued").await;
    assert_eq!(queued["payload"]["clientMessageId"], "cm-away-2");

    // Said: the queue goes out, in its turn…
    drain_spool(&mut runner).await;
    let prompt = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the queued prompt goes out once the spool is drained");
    assert_eq!(prompt["params"]["clientMessageId"], "cm-away");
    let command_id = prompt["params"]["commandId"]
        .as_str()
        .expect("commandId")
        .to_string();
    let turn_id = prompt["params"]["turnId"]
        .as_str()
        .expect("the hub numbered the turn")
        .to_string();
    send_json(
        &mut runner,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": command_id, "state": "accepted"}
        }),
    )
    .await;
    runner_send_event(
        &mut runner,
        "e-start-away",
        vec![turn_started("evt-start-away", &session_id, &turn_id, T1)],
    )
    .await;
    assert_eq!(
        wait_invoked(&client, &hub, &session_id, "cm-away").await,
        T1
    );
    runner_send_event(
        &mut runner,
        "e-end-away",
        vec![turn_ended("evt-end-away", &session_id, &turn_id)],
    )
    .await;
    recv_event(&mut client_ws, "turn.ended").await;

    // …the first one once, then the second.
    assert_client_is_not_told(
        &mut client_ws,
        "prompt.requeued",
        "the prompt was put back in the queue while the runner had it",
    )
    .await;
    let next = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the next queued prompt follows the first");
    assert_eq!(next["params"]["clientMessageId"], "cm-away-2");
    let row = row_of(&client, &hub, &session_id, "cm-away").await;
    assert_eq!(row["deliveryState"], "dispatched", "{row}");
    db.cleanup().await;
}

/// A runner of a build that does not say when its spool is drained is handed
/// its machine's queue on the hello, and has its settling ten seconds after.
/// By then it may still be waiting to begin the prompt it was handed (a
/// permit, a session lock): that prompt is the connection's own — made
/// before the hello or not — and is not taken for one the connection before
/// left. It was, since it was made before the hello that handed it out: put
/// back, and run a second time when its first run ended.
#[tokio::test]
async fn a_prompt_handed_out_on_hello_is_not_taken_back_while_the_runner_holds_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-holds"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-holds").await;
    assert_eq!(
        (status, body["state"].clone()),
        (202, json!("queued")),
        "{body}"
    );
    recv_event(&mut client_ws, "prompt.queued").await;

    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-holds",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true},
                "namespace": "default",
                "activeTurns": []
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello response");
    assert!(resp.get("error").is_none(), "hello failed: {resp}");
    let prompt = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect(
            "a runner that does not say when its spool is drained is handed the queue on hello",
        );
    assert_eq!(prompt["params"]["clientMessageId"], "cm-holds");
    let turn_id = prompt["params"]["turnId"]
        .as_str()
        .expect("the hub numbered the turn")
        .to_string();

    // The settling the hello scheduled, as it runs ten seconds on while the
    // runner has the prompt and has still to begin it.
    let conn_id = hub
        .state
        .runners
        .read()
        .await
        .get("m-holds")
        .expect("the connection is registered")
        .conn_id;
    berry_hub::queue::end_turns_the_runner_no_longer_runs(
        &hub.state,
        "m-holds",
        &[],
        berry_hub::state::now_ms() + 1,
        Some(conn_id),
    )
    .await;
    assert_client_is_not_told(
        &mut client_ws,
        "prompt.requeued",
        "the prompt the runner holds was put back in the queue",
    )
    .await;
    assert!(
        !queue_lists(&client, &hub, &session_id, "cm-holds").await,
        "the prompt the runner holds is not in the queue"
    );
    assert!(
        hub.state
            .active_turns
            .read()
            .await
            .contains_key(&session_id),
        "the prompt's turn is still the connection's"
    );

    // The turn begins and ends: once is once.
    runner_send_event(
        &mut runner,
        "e-start-holds",
        vec![turn_started("evt-start-holds", &session_id, &turn_id, T1)],
    )
    .await;
    assert_eq!(
        wait_invoked(&client, &hub, &session_id, "cm-holds").await,
        T1
    );
    runner_send_event(
        &mut runner,
        "e-end-holds",
        vec![turn_ended("evt-end-holds", &session_id, &turn_id)],
    )
    .await;
    recv_event(&mut client_ws, "turn.ended").await;
    assert_no_prompt_follows(&mut runner, "the prompt was handed out a second time").await;
    db.cleanup().await;
}

/// The hub takes a prompt back when its connection goes before the runner
/// said it accepted it — it cannot know that the runner had, and that the
/// receipt went with the connection. The runner that comes back says it still
/// runs the turn, and the hub hears that turn: the row put back then names a
/// prompt an agent took already, and is not handed out again when the turn
/// ends (it was, and the prompt ran a second time).
#[tokio::test]
async fn a_prompt_taken_though_its_receipt_was_lost_is_not_handed_out_again() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-lost"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-lost",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true},
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello response");
    assert!(resp.get("error").is_none(), "hello failed: {resp}");
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-lost").await;
    assert_eq!(
        (status, body["state"].clone()),
        (202, json!("dispatched")),
        "{body}"
    );
    let prompt = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt goes out");
    let turn_id = prompt["params"]["turnId"]
        .as_str()
        .expect("the hub numbered the turn")
        .to_string();

    // The runner takes it, and the connection goes before the hub is told:
    // the prompt is put back at once.
    runner.close(None).await.ok();
    drop(runner);
    wait_queued(&client, &hub, &session_id, "cm-lost").await;
    let requeued = recv_event(&mut client_ws, "prompt.requeued").await;
    assert_eq!(requeued["payload"]["reason"], "runner_disconnected");

    // Back, with the turn it kept…
    let mut runner2 = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner2 ws");
    send_json(
        &mut runner2,
        &json!({
            "id": "h2",
            "method": "runner.hello",
            "params": {
                "machineId": "m-lost",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true, "spoolDrained": true},
                "namespace": "default",
                "activeTurns": [{
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "startedAtMs": T1,
                    "promptMessageId": "cm-lost"
                }]
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner2, "h2", WAIT)
        .await
        .expect("hello2 response");
    assert!(resp.get("error").is_none(), "hello2 failed: {resp}");

    // …which begins and ends, as far as the hub has heard.
    runner_send_event(
        &mut runner2,
        "e-start-lost",
        vec![turn_started("evt-start-lost", &session_id, &turn_id, T1)],
    )
    .await;
    assert_eq!(
        wait_invoked(&client, &hub, &session_id, "cm-lost").await,
        T1
    );
    runner_send_event(
        &mut runner2,
        "e-end-lost",
        vec![turn_ended("evt-end-lost", &session_id, &turn_id)],
    )
    .await;
    recv_event(&mut client_ws, "turn.ended").await;

    // The row put back names a prompt that ran: it is not handed out now.
    assert_no_prompt_follows(&mut runner2, "a prompt that ran was handed out again").await;
    assert!(
        !queue_lists(&client, &hub, &session_id, "cm-lost").await,
        "nothing of the prompt is left in the queue"
    );
    db.cleanup().await;
}

/// The hub takes a prompt back when its connection goes before the runner
/// said it accepted it — and the runner may have accepted it all the same and
/// finished the whole turn before it came back. Its hello then names no
/// turn, so nothing it says on the spot tells the hub the prompt ran; only
/// its replayed `turn.started` does. The prompt is not handed to that
/// connection before it has said its spool is drained, and by then the
/// replay has said so: it is not handed out again (it went out on the hello,
/// ahead of the replay, and ran a second time).
#[tokio::test]
async fn a_prompt_whose_run_the_hub_never_heard_of_is_not_handed_out_again() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-missed"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-missed",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true},
                "namespace": "default"
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello response");
    assert!(resp.get("error").is_none(), "hello failed: {resp}");
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-missed").await;
    assert_eq!(
        (status, body["state"].clone()),
        (202, json!("dispatched")),
        "{body}"
    );
    let prompt = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt goes out");
    let turn_id = prompt["params"]["turnId"]
        .as_str()
        .expect("the hub numbered the turn")
        .to_string();

    // The runner took it and ran it; the hub heard none of that, and the
    // connection going puts the prompt back at once.
    runner.close(None).await.ok();
    drop(runner);
    wait_queued(&client, &hub, &session_id, "cm-missed").await;
    let requeued = recv_event(&mut client_ws, "prompt.requeued").await;
    assert_eq!(requeued["payload"]["reason"], "runner_disconnected");

    // Back with nothing running — and nothing reaches it before it has said
    // its spool is drained.
    let mut runner2 = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner2 ws");
    send_json(
        &mut runner2,
        &json!({
            "id": "h2",
            "method": "runner.hello",
            "params": {
                "machineId": "m-missed",
                "runnerVersion": "test",
                "capabilities": {"agents": ["claude"], "acceptedReceipt": true, "spoolDrained": true},
                "namespace": "default",
                "activeTurns": []
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner2, "h2", WAIT)
        .await
        .expect("hello2 response");
    assert!(resp.get("error").is_none(), "hello2 failed: {resp}");
    assert_no_prompt_follows(
        &mut runner2,
        "the prompt was handed out before the hub heard what became of it",
    )
    .await;

    // The replay says the turn ran, and the spool is drained.
    runner_send_event(
        &mut runner2,
        "e-start-missed",
        vec![turn_started("evt-start-missed", &session_id, &turn_id, T1)],
    )
    .await;
    assert_eq!(
        wait_invoked(&client, &hub, &session_id, "cm-missed").await,
        T1
    );
    runner_send_event(
        &mut runner2,
        "e-end-missed",
        vec![turn_ended("evt-end-missed", &session_id, &turn_id)],
    )
    .await;
    recv_event(&mut client_ws, "turn.ended").await;
    drain_spool(&mut runner2).await;

    // It is not handed out again.
    assert_no_prompt_follows(&mut runner2, "a prompt that ran was handed out again").await;
    assert!(
        !queue_lists(&client, &hub, &session_id, "cm-missed").await,
        "nothing of the prompt is left in the queue"
    );
    db.cleanup().await;
}

/// A `resume` upgrade cuts a machine's running turns and, once the runner
/// is back on the new build, sends each cut turn's prompt again — the same
/// prompt, which an agent took before the cut. Sent as any other prompt, it
/// waited for the runner to say its spool is drained, and then met the rule
/// that a prompt an agent took already is not handed out again: on
/// 2026-12-29 at 21:38 seven cut turns were not resumed. The hub's own
/// request for the prompt goes out on the hello.
#[tokio::test]
async fn a_turn_cut_by_a_resume_upgrade_is_sent_again_on_the_new_builds_hello() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-again"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // The runner on the build the upgrade replaces, running a turn.
    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner ws");
    send_json(
        &mut runner,
        &json!({
            "id": "h1",
            "method": "runner.hello",
            "params": {
                "machineId": "m-again",
                "runnerVersion": "test",
                "capabilities": {
                    "agents": ["claude"],
                    "acceptedReceipt": true,
                    "spoolDrained": true,
                    "buildSha256": "sha-old"
                },
                "namespace": "default",
                "activeTurns": []
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello response");
    assert!(resp.get("error").is_none(), "hello failed: {resp}");
    drain_spool(&mut runner).await;
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-again").await;
    assert_eq!(
        (status, body["state"].clone()),
        (202, json!("dispatched")),
        "{body}"
    );
    let first = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt goes out");
    let turn_id = first["params"]["turnId"]
        .as_str()
        .expect("the hub numbered the turn")
        .to_string();
    send_json(
        &mut runner,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": first["params"]["commandId"], "state": "accepted"}
        }),
    )
    .await;
    runner_send_event(
        &mut runner,
        "e-start-again",
        vec![turn_started("evt-start-again", &session_id, &turn_id, T1)],
    )
    .await;
    assert_eq!(
        wait_invoked(&client, &hub, &session_id, "cm-again").await,
        T1
    );

    // The upgrade cuts the turn — cancelled, and kept for the new build —
    // and the runner goes to change builds.
    let mut cut = turn_ended("evt-cut-again", &session_id, &turn_id);
    if let BerryEventPayload::TurnEnded {
        outcome,
        stop_reason,
        ..
    } = &mut cut.payload
    {
        *outcome = "cancelled".to_string();
        *stop_reason = Some("cancelled".to_string());
    }
    runner_send_event(&mut runner, "e-cut-again", vec![cut]).await;
    assert_eq!(
        recv_event(&mut client_ws, "turn.ended").await["payload"]["outcome"],
        "cancelled"
    );
    db.store
        .insert_runner_resume(
            "m-again",
            &session_id,
            Some("cm-again"),
            "prompt cm-again",
            &[],
            "sha-new",
            berry_hub::state::now_ms(),
        )
        .await
        .expect("the cut turn is kept for the new build");
    runner.close(None).await.ok();
    drop(runner);

    // Back on the new build: the cut turn's prompt goes out on the hello
    // itself, as a new turn…
    let mut runner2 = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("runner2 ws");
    send_json(
        &mut runner2,
        &json!({
            "id": "h2",
            "method": "runner.hello",
            "params": {
                "machineId": "m-again",
                "runnerVersion": "test",
                "capabilities": {
                    "agents": ["claude"],
                    "acceptedReceipt": true,
                    "spoolDrained": true,
                    "buildSha256": "sha-new"
                },
                "namespace": "default",
                "activeTurns": []
            }
        }),
    )
    .await;
    let resp = recv_response(&mut runner2, "h2", WAIT)
        .await
        .expect("hello2 response");
    assert!(resp.get("error").is_none(), "hello2 failed: {resp}");
    let again = recv_until_method(&mut runner2, "hub.command.prompt", WAIT)
        .await
        .expect("the cut turn's prompt is sent again on the new build's hello");
    assert_eq!(again["params"]["clientMessageId"], "cm-again");
    assert_eq!(again["params"]["prompt"], "prompt cm-again");
    let turn_id_again = again["params"]["turnId"]
        .as_str()
        .expect("the hub numbered the turn")
        .to_string();
    assert_ne!(turn_id_again, turn_id, "it is a new turn");

    // …is left where it is when the runner says its spool is drained…
    drain_spool(&mut runner2).await;
    assert_client_is_not_told(
        &mut client_ws,
        "prompt.requeued",
        "a prompt the hub asked for again was put back in the queue",
    )
    .await;
    assert!(
        hub.state
            .active_turns
            .read()
            .await
            .contains_key(&session_id),
        "the new turn is the connection's"
    );

    // …and runs, once.
    send_json(
        &mut runner2,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": again["params"]["commandId"], "state": "accepted"}
        }),
    )
    .await;
    runner_send_event(
        &mut runner2,
        "e-start-again-2",
        vec![turn_started(
            "evt-start-again-2",
            &session_id,
            &turn_id_again,
            T2,
        )],
    )
    .await;
    recv_event(&mut client_ws, "turn.started").await;
    runner_send_event(
        &mut runner2,
        "e-end-again-2",
        vec![turn_ended("evt-end-again-2", &session_id, &turn_id_again)],
    )
    .await;
    recv_event(&mut client_ws, "turn.ended").await;
    assert_no_prompt_follows(&mut runner2, "the prompt was sent a third time").await;
    assert!(
        !queue_lists(&client, &hub, &session_id, "cm-again").await,
        "nothing of the prompt is left in the queue"
    );
    db.cleanup().await;
}

/// A prompt the runner answers with `duplicate` (or an older runner's bare
/// `applied`, with no turn started) was already completed on that runner
/// before: the hub's unstarted placeholder must be settled instead of
/// waiting forever, requeueing the same prompt on every reconnect. It marks
/// the prompt taken, ends the placeholder turn, and leaves the session free
/// for the next prompt.
#[tokio::test]
async fn a_prompt_the_runner_already_completed_is_settled_without_a_turn() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"machineId": "m-dup"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "create session: {body}");
    let session_id = body["session"]["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-dup").await;

    async fn wait_settled(client: &Client, hub: &Hub, session_id: &str, id: &str) {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let row = row_of(client, hub, session_id, id).await;
            if row["invokedAt"].is_i64() && row["deliveryState"] == "dispatched" {
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "the duplicate prompt {id} was not settled: {row}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let deadline = tokio::time::Instant::now() + WAIT;
        while berry_hub::queue::active_turn(&hub.state, session_id)
            .await
            .is_some()
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the placeholder turn of {id} was not cleared"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    // An older runner skips its duplicate with a bare `applied` receipt and
    // no turn events at all.
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-dup").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt command");
    send_json(
        &mut runner,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": cmd["params"]["commandId"], "state": "applied"}
        }),
    )
    .await;
    wait_settled(&client, &hub, &session_id, "cm-dup").await;

    // A newer runner names it `duplicate`. The session is free immediately,
    // and the same settlement applies.
    let (status, body) = send_prompt(&client, &hub, &session_id, "cm-dup-2").await;
    assert_eq!((status, body["state"].clone()), (202, json!("dispatched")));
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("second prompt command");
    send_json(
        &mut runner,
        &json!({
            "method": "runner.command.receipt",
            "params": {"commandId": cmd["params"]["commandId"], "state": "duplicate"}
        }),
    )
    .await;
    wait_settled(&client, &hub, &session_id, "cm-dup-2").await;

    db.cleanup().await;
}
