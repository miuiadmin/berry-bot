//! Integration tests for the M3 B3a prompt queue: FIFO dispatch after
//! `turn.ended`, queued cancel, steer, and auth/namespace isolation.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef, TurnJobOutcome,
    TurnJobState,
};
use berry_store::NewMessage;
use common::*;
use futures_util::SinkExt;
use reqwest::Client;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMessage;

const WAIT: Duration = Duration::from_secs(2);

fn turn_started(event_id: &str, session_id: &str, turn_id: &str) -> BerryEvent {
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
    ev.timestamp = 1_700_000_000_000;
    ev
}

fn turn_ended(event_id: &str, session_id: &str, turn_id: &str, outcome: &str) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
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
    ev.turn_id = Some(turn_id.to_string());
    ev.timestamp = 1_700_000_000_100;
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

async fn connect_runner_with_caps(hub: &Hub, machine_id: &str, capabilities: Value) -> Ws {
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
                "capabilities": capabilities,
                "namespace": "default"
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

/// Send a `runner.event` batch from the fake runner and wait for its response
/// (the response is always queued before any follow-up hub command).
async fn runner_send_event(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    send_json(runner, &event_frame(id, events)).await;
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

async fn get_queue(client: &Client, hub: &Hub, session_id: &str, bearer: Option<&str>) -> Value {
    let (status, body) = get_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/queue"),
        bearer,
    )
    .await;
    assert_eq!(status, 200, "GET queue: {body}");
    body
}

async fn get_messages(client: &Client, hub: &Hub, session_id: &str) -> Vec<Value> {
    let (status, body) = get_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/messages"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "GET messages: {body}");
    body["messages"].as_array().cloned().unwrap_or_default()
}

async fn register_user(
    client: &Client,
    hub: &Hub,
    username: &str,
    password: &str,
    namespace: &str,
    bearer: Option<&str>,
) -> (u16, Value) {
    post_json(
        client,
        hub,
        "/api/v1/auth/register",
        json!({"username": username, "password": password, "namespace": namespace}),
        bearer,
    )
    .await
}

async fn login_token(client: &Client, hub: &Hub, username: &str, password: &str) -> String {
    let (status, body) = post_json(
        client,
        hub,
        "/api/v1/auth/login",
        json!({"username": username, "password": password}),
        None,
    )
    .await;
    assert_eq!(status, 200, "login {username}: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken string")
        .to_string()
}

async fn connect_runner_in_namespace(hub: &Hub, machine_id: &str, namespace: &str) -> Ws {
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
                "namespace": namespace,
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

// ---------------------------------------------------------------------------
// 1. Queue: FIFO dispatch after turn.ended
// ---------------------------------------------------------------------------

#[tokio::test]
async fn queued_prompts_dispatch_fifo_after_turn_ended() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping queued_prompts_dispatch_fifo_after_turn_ended: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // Fake runner announces turn_1 active.
    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let started = recv_event(&mut client_ws, "turn.started").await;
    assert_eq!(started["turnId"], "turn_1");

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");

    // Prompt A while turn_1 is active -> queued.
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "prompt A", "commandId": "cmd-a", "clientMessageId": "cm-a"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt A: {body}");
    assert_eq!(body["commandId"], "cmd-a");
    assert_eq!(body["state"], "queued");
    let queued_a = recv_event(&mut client_ws, "prompt.queued").await;
    assert_eq!(queued_a["payload"]["clientMessageId"], "cm-a");
    assert_eq!(queued_a["payload"]["localId"], "cm-a");
    assert_eq!(queued_a["payload"]["text"], "prompt A");
    assert_eq!(queued_a["channel"], "state");
    assert_eq!(queued_a["source"]["kind"], "hub");
    assert_eq!(queued_a["origin"], "live");
    assert!(queued_a["turnId"].is_null());
    assert!(queued_a["eventId"].as_str().unwrap().starts_with("evt_"));
    assert!(queued_a["seq"].as_i64().unwrap_or(0) > 0);

    // Prompt B -> queued behind A.
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "prompt B", "commandId": "cmd-b", "clientMessageId": "cm-b"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt B: {body}");
    assert_eq!(body["commandId"], "cmd-b");
    assert_eq!(body["state"], "queued");
    let queued_b = recv_event(&mut client_ws, "prompt.queued").await;
    assert_eq!(queued_b["payload"]["clientMessageId"], "cm-b");
    assert!(
        queued_b["seq"].as_i64().unwrap() > queued_a["seq"].as_i64().unwrap(),
        "prompt.queued seqs must increase"
    );

    // Re-POSTing the same clientMessageId while queued is idempotent: same
    // commandId, no duplicate queue entry, no new prompt.queued event.
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "prompt A", "commandId": "cmd-other", "clientMessageId": "cm-a"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt A retry: {body}");
    assert_eq!(body["commandId"], "cmd-a");
    assert_eq!(body["state"], "queued");

    // The runner received no prompt command while turn_1 is active.
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "runner must not receive a prompt while a turn is active"
    );

    // GET queue -> two items in FIFO order.
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    let items = q["items"].as_array().unwrap();
    assert_eq!(items.len(), 2, "queue: {q}");
    assert_eq!(items[0]["clientMessageId"], "cm-a");
    assert_eq!(items[0]["commandId"], "cmd-a");
    assert_eq!(items[0]["prompt"], "prompt A");
    assert!(items[0]["enqueuedAt"].as_i64().unwrap_or(0) > 0);
    assert_eq!(items[1]["clientMessageId"], "cm-b");
    assert_eq!(items[1]["commandId"], "cmd-b");
    assert_eq!(items[1]["prompt"], "prompt B");

    // Both user messages are projected as `queued`.
    let msgs = get_messages(&client, &hub, &session_id).await;
    for id in ["cm-a", "cm-b"] {
        let m = msgs
            .iter()
            .find(|m| m["id"] == id)
            .unwrap_or_else(|| panic!("message {id} projected: {msgs:?}"));
        assert_eq!(m["role"], "user");
        assert_eq!(m["deliveryState"], "queued");
    }

    // turn_1 ends -> hub dispatches A (FIFO head).
    runner_send_event(
        &mut runner,
        "e-end-1",
        vec![turn_ended("evt-end-1", &session_id, "turn_1", "completed")],
    )
    .await;
    let cmd_a = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt A dispatched");
    assert_eq!(cmd_a["params"]["commandId"], "cmd-a");
    assert_eq!(cmd_a["params"]["sessionId"], session_id);
    assert_eq!(cmd_a["params"]["prompt"], "prompt A");
    assert_eq!(cmd_a["params"]["clientMessageId"], "cm-a");

    let consumed_a = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed_a["payload"]["clientMessageId"], "cm-a");
    assert_eq!(consumed_a["payload"]["localId"], "cm-a");

    // Queue now holds only B; A's projection is `dispatched`.
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    let items = q["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["clientMessageId"], "cm-b");
    let msgs = get_messages(&client, &hub, &session_id).await;
    let msg_a = msgs.iter().find(|m| m["id"] == "cm-a").unwrap();
    assert_eq!(msg_a["deliveryState"], "dispatched");

    // Simulate the runner starting + ending turn_2 for A -> B dispatches.
    runner_send_event(
        &mut runner,
        "e-start-2",
        vec![turn_started("evt-start-2", &session_id, "turn_2")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;
    runner_send_event(
        &mut runner,
        "e-end-2",
        vec![turn_ended("evt-end-2", &session_id, "turn_2", "completed")],
    )
    .await;
    let cmd_b = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt B dispatched");
    assert_eq!(cmd_b["params"]["commandId"], "cmd-b");
    assert_eq!(cmd_b["params"]["prompt"], "prompt B");
    assert_eq!(cmd_b["params"]["clientMessageId"], "cm-b");
    let consumed_b = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed_b["payload"]["clientMessageId"], "cm-b");

    // Queue is empty now.
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");

    // Ending the next turn with an empty queue dispatches nothing.
    runner_send_event(
        &mut runner,
        "e-start-3",
        vec![turn_started("evt-start-3", &session_id, "turn_3")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;
    runner_send_event(
        &mut runner,
        "e-end-3",
        vec![turn_ended("evt-end-3", &session_id, "turn_3", "completed")],
    )
    .await;
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "empty queue must not dispatch a prompt"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Cancel queued prompt
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cancel_queued_prompt_and_errors() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping cancel_queued_prompt_and_errors: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;

    // Queue C, then cancel it.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "prompt C", "commandId": "cmd-c", "clientMessageId": "cm-c"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt C: {body}");
    assert_eq!(body["state"], "queued");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-c/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "cancel cm-c: {body}");
    assert_eq!(body["clientMessageId"], "cm-c");
    assert_eq!(body["state"], "cancelled");

    let cancelled = recv_event(&mut client_ws, "prompt.cancelled").await;
    assert_eq!(cancelled["payload"]["clientMessageId"], "cm-c");
    assert_eq!(cancelled["payload"]["localId"], "cm-c");
    assert_eq!(cancelled["payload"]["reason"], "user");
    assert_eq!(cancelled["channel"], "state");
    assert_eq!(cancelled["source"]["kind"], "hub");

    // Queue is empty and C's projection is `cancelled`.
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");
    let msgs = get_messages(&client, &hub, &session_id).await;
    let msg_c = msgs.iter().find(|m| m["id"] == "cm-c").unwrap();
    assert_eq!(msg_c["deliveryState"], "cancelled");

    // Turn ends -> cancelled C is never dispatched.
    runner_send_event(
        &mut runner,
        "e-end-1",
        vec![turn_ended("evt-end-1", &session_id, "turn_1", "completed")],
    )
    .await;
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "cancelled prompt must not be dispatched"
    );

    // Cancelling it again says the same thing again: it is cancelled.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-c/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "cancel cancelled: {body}");
    assert_eq!(body["state"], "cancelled");

    // Unknown id -> 404 queued_prompt_not_found.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-nope/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "cancel nonexistent: {body}");
    assert_eq!(body["error"]["code"], "queued_prompt_not_found");

    // No active turn left: prompt D takes the immediate dispatch path.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "prompt D", "commandId": "cmd-d", "clientMessageId": "cm-d"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt D: {body}");
    assert_eq!(body["commandId"], "cmd-d");
    assert_eq!(body["state"], "dispatched");
    let cmd_d = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt D dispatched immediately");
    assert_eq!(cmd_d["params"]["commandId"], "cmd-d");
    let d_turn = cmd_d["params"]["turnId"]
        .as_str()
        .expect("the hub assigned prompt D its turn id")
        .to_string();
    assert_eq!(
        cmd_d["params"]["turnNumber"].as_u64(),
        d_turn
            .strip_prefix("turn_")
            .and_then(|n| n.parse::<u64>().ok()),
        "the dispatch number and identity are one"
    );
    let msgs = get_messages(&client, &hub, &session_id).await;
    let msg_d = msgs.iter().find(|m| m["id"] == "cm-d").unwrap();
    assert_eq!(msg_d["deliveryState"], "dispatched");

    // Cancel on an already-dispatched immediate prompt -> 409 not_queued.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-d/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "cancel dispatched: {body}");
    assert_eq!(body["error"]["code"], "not_queued");

    // While D is active, queue E; ending D's turn dispatches E, after which
    // cancelling E (consumed, no longer queued) -> 409 not_queued.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "prompt E", "commandId": "cmd-e", "clientMessageId": "cm-e"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt E: {body}");
    assert_eq!(body["state"], "queued");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;

    // The runner echoes the turn id the hub handed prompt D.
    runner_send_event(
        &mut runner,
        "e-end-d",
        vec![turn_ended("evt-end-d", &session_id, &d_turn, "completed")],
    )
    .await;
    let cmd_e = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt E dispatched after D ended");
    assert_eq!(cmd_e["params"]["commandId"], "cmd-e");
    let _ = recv_event(&mut client_ws, "prompt.consumed").await;

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-e/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "cancel consumed: {body}");
    assert_eq!(body["error"]["code"], "not_queued");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2b. Retry: a prompt that never reached an agent is sent again
// ---------------------------------------------------------------------------

/// `POST …/messages/{id}/retry` answers from the record, in the old hub's
/// words: a prompt nobody took goes back on the queue and out at once, one
/// on its way now is left alone, one an agent took is said so — and one the
/// person took back never comes back. Nothing is handed out twice by asking.
#[tokio::test]
async fn retry_sends_a_prompt_no_agent_took_again_and_nothing_twice() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping retry test: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    let retry = |id: &'static str| {
        let client = client.clone();
        let url = hub.url(&format!(
            "/api/v1/sessions/{session_id}/messages/{id}/retry"
        ));
        async move {
            let resp = client
                .post(url)
                .bearer_auth(CLIENT_TOKEN)
                .json(&json!({}))
                .send()
                .await
                .expect("POST retry");
            let status = resp.status().as_u16();
            let body: Value = resp.json().await.expect("retry json");
            (status, body)
        }
    };

    // A day-old prompt that never reached an agent: its row says `lost`, as
    // the sweep says of a `queued` row with no queue row behind it.
    db.store
        .insert_message_next_seq(NewMessage {
            id: "local-old".into(),
            session_id: session_id.clone(),
            seq: 0,
            local_id: Some("local-old".into()),
            role: Some("user".into()),
            content: json!({"type": "text", "text": "yesterday's prompt"}),
            created_at: 1_700_000_000_000,
        })
        .await
        .expect("the lost prompt's row");
    db.store
        .set_message_delivery_state(&session_id, "local-old", "lost")
        .await
        .expect("lost");

    // Nothing of that id: said so, and nothing happens.
    let (status, body) = retry("local-nope").await;
    assert_eq!(status, 200, "retry unknown: {body}");
    assert_eq!(body, json!({"status": "not_found"}));
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "nothing is handed out for an unknown id"
    );

    // Sent again: back on the queue, said with `prompt.requeued`, and handed
    // out at once — the session is idle and its runner is there.
    let (status, body) = retry("local-old").await;
    assert_eq!(status, 200, "retry lost: {body}");
    assert_eq!(body, json!({"status": "retried", "localId": "local-old"}));
    let requeued = recv_event(&mut client_ws, "prompt.requeued").await;
    assert_eq!(requeued["payload"]["clientMessageId"], "local-old");
    assert_eq!(requeued["payload"]["localId"], "local-old");
    assert_eq!(requeued["payload"]["reason"], "retry");
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the retried prompt is handed out at once");
    assert_eq!(cmd["params"]["clientMessageId"], "local-old");
    assert_eq!(cmd["params"]["prompt"], "yesterday's prompt");
    let _ = recv_event(&mut client_ws, "prompt.consumed").await;
    let msgs = get_messages(&client, &hub, &session_id).await;
    let old = msgs.iter().find(|m| m["id"] == "local-old").unwrap();
    assert_eq!(old["deliveryState"], "dispatched");
    assert!(
        get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // On its way to the agent right now: not now, and not a second time.
    let (status, body) = retry("local-old").await;
    assert_eq!(status, 200, "retry in flight: {body}");
    assert_eq!(body, json!({"status": "not_now", "localId": "local-old"}));
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "a prompt on its way is not handed out twice"
    );

    // The agent took it: said so, with when.
    let turn = cmd["params"]["turnId"].as_str().unwrap().to_string();
    runner_send_event(
        &mut runner,
        "e-start-retry",
        vec![turn_started("evt-start-retry", &session_id, &turn)],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;
    let (status, body) = retry("local-old").await;
    assert_eq!(status, 200, "retry taken: {body}");
    assert_eq!(body["status"], "invoked");
    assert_eq!(body["localId"], "local-old");
    assert!(body["invokedAt"].as_i64().is_some(), "{body}");

    // A prompt waiting behind the running turn: it was queued already, and
    // asking for it now leaves it there until the turn ends.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "behind", "commandId": "cmd-behind", "clientMessageId": "cm-behind"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt behind: {body}");
    assert_eq!(body["state"], "queued");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;
    let (status, body) = retry("cm-behind").await;
    assert_eq!(status, 200, "retry queued: {body}");
    assert_eq!(body, json!({"status": "queued", "localId": "cm-behind"}));
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "a prompt behind a running turn waits"
    );
    runner_send_event(
        &mut runner,
        "e-end-retry",
        vec![turn_ended("evt-end-retry", &session_id, &turn, "completed")],
    )
    .await;
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the waiting prompt goes out when the turn ends");
    assert_eq!(cmd["params"]["clientMessageId"], "cm-behind");
    let _ = recv_event(&mut client_ws, "prompt.consumed").await;

    // One the person took back is gone for good: not found, not sent.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "taken back", "commandId": "cmd-back", "clientMessageId": "cm-back"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt back: {body}");
    assert_eq!(body["state"], "queued");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-back/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "cancel back: {body}");
    assert_eq!(body["state"], "cancelled");
    let _ = recv_event(&mut client_ws, "prompt.cancelled").await;
    let (status, body) = retry("cm-back").await;
    assert_eq!(status, 200, "retry cancelled: {body}");
    assert_eq!(body, json!({"status": "not_found"}));
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    assert!(
        q["items"].as_array().unwrap().is_empty(),
        "a cancelled prompt stays cancelled: {q}"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Steer queued prompt
// ---------------------------------------------------------------------------

#[tokio::test]
async fn steer_queued_prompt_cancels_current_turn_and_dispatches() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping steer_queued_prompt_cancels_current_turn_and_dispatches: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;

    // Queue D then E while turn_1 is active.
    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    for (cm, cmd, text) in [("cm-d", "cmd-d", "prompt D"), ("cm-e", "cmd-e", "prompt E")] {
        let (status, body) = post_json(
            &client,
            &hub,
            &prompt_path,
            json!({"prompt": text, "commandId": cmd, "clientMessageId": cm}),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 202, "queue {cm}: {body}");
        assert_eq!(body["state"], "queued");
        let _ = recv_event(&mut client_ws, "prompt.queued").await;
    }

    // Steer E -> 200 {clientMessageId, state:"steered"}.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-e/steer"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "steer cm-e: {body}");
    assert_eq!(body["clientMessageId"], "cm-e");
    assert_eq!(body["state"], "steered");

    // Runner receives hub.command.cancel(reason steer) then hub.command.prompt(E).
    let cancel = recv_until_method(&mut runner, "hub.command.cancel", WAIT)
        .await
        .expect("steer cancel command");
    assert_eq!(cancel["params"]["sessionId"], session_id);
    assert_eq!(cancel["params"]["reason"], "steer");
    assert!(
        cancel["params"]["commandId"]
            .as_str()
            .unwrap()
            .starts_with("cmd_"),
        "generated cancel commandId: {cancel}"
    );
    let steer_cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("steered prompt command");
    assert_eq!(steer_cmd["params"]["commandId"], "cmd-e");
    assert_eq!(steer_cmd["params"]["sessionId"], session_id);
    assert_eq!(steer_cmd["params"]["prompt"], "prompt E");
    assert_eq!(steer_cmd["params"]["clientMessageId"], "cm-e");

    // Client receives prompt.steered for E (and no prompt.consumed for E).
    let steered = recv_event(&mut client_ws, "prompt.steered").await;
    assert_eq!(steered["payload"]["clientMessageId"], "cm-e");
    assert_eq!(steered["payload"]["localId"], "cm-e");
    assert_eq!(steered["channel"], "state");
    assert_eq!(steered["source"]["kind"], "hub");

    // Queue now holds only D; E's projection is `dispatched`.
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    let items = q["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "queue after steer: {q}");
    assert_eq!(items[0]["clientMessageId"], "cm-d");
    let msgs = get_messages(&client, &hub, &session_id).await;
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-e").unwrap()["deliveryState"],
        "dispatched"
    );
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-d").unwrap()["deliveryState"],
        "queued"
    );

    // The superseded turn_1 ending late must NOT clear the steered turn or
    // dispatch D.
    runner_send_event(
        &mut runner,
        "e-end-1",
        vec![turn_ended("evt-end-1", &session_id, "turn_1", "cancelled")],
    )
    .await;
    assert!(
        recv_json(&mut runner, Duration::from_millis(300))
            .await
            .is_none(),
        "stale turn.ended must not dispatch the next queued prompt"
    );

    // New turn_2 starts for E, then ends -> D dispatches.
    runner_send_event(
        &mut runner,
        "e-start-2",
        vec![turn_started("evt-start-2", &session_id, "turn_2")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;
    runner_send_event(
        &mut runner,
        "e-end-2",
        vec![turn_ended("evt-end-2", &session_id, "turn_2", "completed")],
    )
    .await;
    let cmd_d = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt D dispatched after steered turn ended");
    assert_eq!(cmd_d["params"]["commandId"], "cmd-d");
    assert_eq!(cmd_d["params"]["prompt"], "prompt D");
    assert_eq!(cmd_d["params"]["clientMessageId"], "cm-d");
    let consumed_d = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed_d["payload"]["clientMessageId"], "cm-d");
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");

    // Steer errors: unknown id -> 404; already-dispatched E -> 409 not_queued.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-nope/steer"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "steer nonexistent: {body}");
    assert_eq!(body["error"]["code"], "queued_prompt_not_found");

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-e/steer"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "steer dispatched: {body}");
    assert_eq!(body["error"]["code"], "not_queued");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3b. Runner disconnect clears active; reconnect dispatches the queue head
// ---------------------------------------------------------------------------

#[tokio::test]
async fn runner_reconnect_dispatches_queued_prompt() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping runner_reconnect_dispatches_queued_prompt: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;

    // Queue a prompt while turn_1 is active.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "after reconnect", "commandId": "cmd-r", "clientMessageId": "cm-r"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "queue prompt: {body}");
    assert_eq!(body["state"], "queued");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;

    // Disconnect the runner: active turn tracking is cleared, queue stays.
    let _ = runner.send(WsMessage::Close(None)).await;
    drop(runner);
    let mut offline = false;
    for _ in 0..100 {
        if db
            .store
            .get_machine("m1")
            .await
            .unwrap()
            .map(|m| m.online_state == "offline")
            .unwrap_or(false)
        {
            offline = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        offline,
        "machine never marked offline after runner disconnect"
    );
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    assert_eq!(q["items"].as_array().unwrap().len(), 1, "queue: {q}");

    // A fresh runner.hello for the machine clears stale active state and
    // dispatches the queue head.
    let mut runner2 = connect_runner(&hub, "m1").await;
    let cmd = recv_until_method(&mut runner2, "hub.command.prompt", WAIT)
        .await
        .expect("queued prompt dispatched after runner.hello");
    assert_eq!(cmd["params"]["commandId"], "cmd-r");
    assert_eq!(cmd["params"]["sessionId"], session_id);
    assert_eq!(cmd["params"]["prompt"], "after reconnect");
    assert_eq!(cmd["params"]["clientMessageId"], "cm-r");

    let consumed = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed["payload"]["clientMessageId"], "cm-r");
    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. Auth + namespace isolation for queue endpoints
// ---------------------------------------------------------------------------

#[tokio::test]
async fn queue_auth_and_namespace_isolation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping queue_auth_and_namespace_isolation: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Two users in two namespaces. Anonymous bootstrap is pinned to
    // "default", so the first user is registered with the admin token.
    let (status, body) = register_user(
        &client,
        &hub,
        "alice",
        "password123",
        "ns-a",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register alice: {body}");
    let (status, body) = register_user(
        &client,
        &hub,
        "bob",
        "password123",
        "ns-b",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register bob: {body}");
    let token_a = login_token(&client, &hub, "alice", "password123").await;
    let token_b = login_token(&client, &hub, "bob", "password123").await;

    let mut runner_a = connect_runner_in_namespace(&hub, "m-a", "ns-a").await;

    // Alice creates a session in her own namespace.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-q-a", "machineId": "m-a"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "create alice session: {body}");
    assert_eq!(body["session"]["namespace"], "ns-a");
    let sid = "sess-q-a".to_string();

    // No credentials -> 401 on every queue endpoint.
    for (method, path) in [
        ("GET", format!("/api/v1/sessions/{sid}/queue")),
        ("POST", format!("/api/v1/sessions/{sid}/queue/cm-x/cancel")),
        ("POST", format!("/api/v1/sessions/{sid}/queue/cm-x/steer")),
        (
            "POST",
            format!("/api/v1/sessions/{sid}/messages/cm-x/retry"),
        ),
    ] {
        let (status, body) = if method == "GET" {
            get_json(&client, &hub, &path, None).await
        } else {
            post_json(&client, &hub, &path, json!({}), None).await
        };
        assert_eq!(status, 401, "{method} {path}: {body}");
        assert_eq!(body["error"]["code"], "unauthorized");
    }

    // Bob (other namespace) sees the session as nonexistent -> 404.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/queue"),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404, "bob GET queue: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");
    for action in [
        "queue/cm-x/cancel".to_string(),
        "queue/cm-x/steer".to_string(),
        "messages/cm-x/retry".to_string(),
    ] {
        let (status, body) = post_json(
            &client,
            &hub,
            &format!("/api/v1/sessions/{sid}/{action}"),
            json!({}),
            Some(&token_b),
        )
        .await;
        assert_eq!(status, 404, "bob {action}: {body}");
        assert_eq!(body["error"]["code"], "session_not_found");
    }

    // Alice's own queue is empty and she can drive the full queue flow.
    let q = get_queue(&client, &hub, &sid, Some(&token_a)).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");

    runner_send_event(
        &mut runner_a,
        "e-start-1",
        vec![turn_started("evt-start-1", &sid, "turn_1")],
    )
    .await;
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/prompt"),
        json!({"prompt": "alice queued", "commandId": "cmd-a1", "clientMessageId": "cm-a1"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 202, "alice queue prompt: {body}");
    assert_eq!(body["state"], "queued");

    let q = get_queue(&client, &hub, &sid, Some(&token_a)).await;
    let items = q["items"].as_array().unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["clientMessageId"], "cm-a1");

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/queue/cm-a1/cancel"),
        json!({}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "alice cancel: {body}");
    assert_eq!(body["state"], "cancelled");

    let q = get_queue(&client, &hub, &sid, Some(&token_a)).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");

    // Bob's failed attempts changed nothing on Alice's session.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/messages"),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404, "bob messages: {body}");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn queue_rejects_prompt_when_session_queue_is_full() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping queue_rejects_prompt_when_session_queue_is_full: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.queue_max_per_session = 2;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with queue limit");
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-qmax"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-qmax").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    runner_send_event(
        &mut runner,
        "e-start",
        vec![turn_started("evt-start", &session_id, "turn_1")],
    )
    .await;
    recv_event(&mut client_ws, "turn.started").await;

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");

    for (i, cmid) in ["cm-q1", "cm-q2"].iter().enumerate() {
        let (status, body) = post_json(
            &client,
            &hub,
            &prompt_path,
            json!({"prompt": format!("queued {i}"), "commandId": format!("cmd-q{i}"), "clientMessageId": cmid}),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 202, "queue {i}: {body}");
        assert_eq!(body["state"], "queued");
        recv_event(&mut client_ws, "prompt.queued").await;
    }

    // The 3rd prompt hits the per-session cap -> 409 queue_full; nothing is
    // inserted (no queue row, no message row, no prompt.queued event).
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "overflow", "commandId": "cmd-q3", "clientMessageId": "cm-q3"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "queue full: {body}");
    assert_eq!(body["error"]["code"], "queue_full");
    assert!(
        recv_json(&mut client_ws, Duration::from_millis(200))
            .await
            .is_none(),
        "rejected prompt must not emit prompt.queued"
    );

    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    assert_eq!(q["items"].as_array().unwrap().len(), 2);
    let messages = get_messages(&client, &hub, &session_id).await;
    assert!(
        !messages.iter().any(|m| m["id"] == "cm-q3"),
        "rejected prompt must not project a message: {messages:?}"
    );
    let queued_events: i64 = sqlx::query_scalar(
        "SELECT CAST(COUNT(*) AS SIGNED) FROM session_events \
         WHERE session_id = ? AND event_type = 'prompt.queued'",
    )
    .bind(&session_id)
    .fetch_one(db.store.pool())
    .await
    .unwrap();
    assert_eq!(queued_events, 2, "rejected prompt must not append an event");

    // Re-posting an already-queued clientMessageId is still idempotent even
    // when the queue is full (no new row/event, returns the original commandId).
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "queued 0", "commandId": "cmd-other", "clientMessageId": "cm-q1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "idempotent re-post: {body}");
    assert_eq!(body["commandId"], "cmd-q0");
    assert_eq!(body["state"], "queued");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn steer_queued_prompt_uses_hub_steer_on_a_steer_capable_dsh_runner() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping steer_queued_prompt_uses_hub_steer_on_a_steer_capable_dsh_runner: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1", "agent": "dsh"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut hello = runner_hello("h1", "m1");
    hello["params"]["capabilities"] = json!({"test": true, "steer": true});
    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect steer runner ws");
    send_json(&mut runner, &hello).await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    for (cm, cmd, text) in [("cm-d", "cmd-d", "prompt D"), ("cm-e", "cmd-e", "prompt E")] {
        let (status, body) = post_json(
            &client,
            &hub,
            &prompt_path,
            json!({"prompt": text, "commandId": cmd, "clientMessageId": cm}),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 202, "queue {cm}: {body}");
        assert_eq!(body["state"], "queued");
        let _ = recv_event(&mut client_ws, "prompt.queued").await;
    }

    let steer_url = hub.url(&format!("/api/v1/sessions/{session_id}/queue/cm-e/steer"));
    let steering = tokio::spawn(async move {
        let resp = Client::new()
            .post(steer_url)
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({}))
            .send()
            .await
            .expect("steer POST");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.expect("steer body");
        (status, body)
    });

    // The hub asks the steer-capable runner over hub.steer (a request with
    // an id) instead of sending cancel + a new prompt.
    let steer_req = recv_until_method(&mut runner, "hub.steer", WAIT)
        .await
        .expect("hub.steer request");
    assert_eq!(steer_req["params"]["sessionId"], session_id);
    assert_eq!(steer_req["params"]["prompt"], "prompt E");
    let request_id = steer_req["id"].clone();
    send_json(
        &mut runner,
        &json!({"id": request_id, "result": {"ok": true}}),
    )
    .await;

    let (status, body) = steering.await.expect("steer task");
    assert_eq!(status, 200, "soft steer: {body}");
    assert_eq!(body["clientMessageId"], "cm-e");
    assert_eq!(body["state"], "steered");
    assert!(
        recv_until_method(
            &mut runner,
            "hub.command.cancel",
            Duration::from_millis(250)
        )
        .await
        .is_none(),
        "a steered DSH turn must not be cancelled"
    );
    let steered = recv_event(&mut client_ws, "prompt.steered").await;
    assert_eq!(steered["payload"]["clientMessageId"], "cm-e");

    let q = get_queue(&client, &hub, &session_id, Some(CLIENT_TOKEN)).await;
    let items = q["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "queue after soft steer: {q}");
    assert_eq!(items[0]["clientMessageId"], "cm-d");
    let msgs = get_messages(&client, &hub, &session_id).await;
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-e").unwrap()["deliveryState"],
        "dispatched"
    );
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-d").unwrap()["deliveryState"],
        "queued"
    );
}

#[tokio::test]
async fn the_first_live_delta_of_a_turn_is_noted_once_without_message_text() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping the_first_live_delta_of_a_turn_is_noted_once_without_message_text: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "hello there", "clientMessageId": "cm-live"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    let _cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("prompt reaches the runner");

    // One turn with two live deltas of different kinds: the metric is one
    // observation for the turn, and it carries no message text.
    let mut delta = BerryEvent::new(
        "evt-live-1",
        &session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s-live"),
            offset: 0,
            delta: "secret answer".into(),
            revision: None,
        },
    );
    delta.turn_id = Some("turn_1".into());
    let mut think = delta.clone();
    think.event_id = "evt-live-2".into();
    think.payload = BerryEventPayload::ThinkingDelta {
        stream: StreamRef::reasoning("s-think"),
        offset: 0,
        delta: "secret thought".into(),
        revision: None,
    };
    runner_send_event(
        &mut runner,
        "e-live",
        vec![
            turn_started("evt-start-live", &session_id, "turn_1"),
            delta,
            think,
        ],
    )
    .await;

    let deadline = tokio::time::Instant::now() + WAIT;
    let items = loop {
        let (status, body) = get_json(
            &client,
            &hub,
            &format!("/api/v1/sessions/{session_id}/observations?kind=turn.first_live"),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        let items = body["items"].as_array().cloned().unwrap_or_default();
        if !items.is_empty() || tokio::time::Instant::now() > deadline {
            break items;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(
        items.len(),
        1,
        "one turn.first_live observation per turn, not per delta: {items:?}"
    );
    assert_eq!(items[0]["kind"], "turn.first_live");
    let payload = &items[0]["payload"];
    assert_eq!(payload["turnId"], "turn_1");
    assert_eq!(payload["kind"], "message.delta");
    assert!(
        payload["firstLiveMs"].as_i64().unwrap_or(-1) >= 0,
        "{payload}"
    );
    assert!(
        payload["sinceTurnStartedMs"].as_i64().unwrap_or(-1) >= 0,
        "{payload}"
    );
    let recorded = serde_json::to_string(&items).unwrap();
    assert!(
        !recorded.contains("secret answer") && !recorded.contains("secret thought"),
        "the metric never carries message text: {recorded}"
    );

    db.cleanup().await;
}

/// `2.1-W1-06` / `PR-P1`: the full legacy `prompt.wait_changed` contract,
/// end to end — dispatching behind an unannounced turn, agent_turn with the
/// holding turn's clock, awaiting_user while a permission is pending and back,
/// then the clear once the queue drains.
#[tokio::test]
async fn prompt_wait_changed_follows_the_queue_state_machine() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping prompt_wait_changed_follows_the_queue_state_machine: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session =
        create_session(&client, &hub, json!({"machineId": "m1", "agent": "claude"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // The agent's own turn opens; `turn.started` carries the hub's clock.
    runner_send_event(
        &mut runner,
        "e-wait-start",
        vec![turn_started("evt-wait-start", &session_id, "turn_1")],
    )
    .await;
    let started = recv_event(&mut client_ws, "turn.started").await;
    assert_eq!(started["turnId"], "turn_1");
    let turn_started_at = 1_700_000_000_000i64;

    // Prompt A joins the queue behind the open turn.
    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "prompt A", "commandId": "cmd-wa", "clientMessageId": "cm-wa"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    let _queued = recv_event(&mut client_ws, "prompt.queued").await;
    let wait = recv_event(&mut client_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["waiting"], true, "{wait}");
    assert_eq!(wait["payload"]["reason"], "agent_turn", "{wait}");
    assert_eq!(wait["payload"]["turnStartedAt"], turn_started_at, "{wait}");
    assert!(
        wait["payload"]["since"].as_i64().unwrap_or(0) > 1_700_000_000_000,
        "{wait}"
    );
    assert_eq!(wait["payload"]["lastProgressAt"], turn_started_at, "{wait}");
    assert!(wait["payload"]["attempts"].is_null(), "{wait}");

    // Prompt B behind A: same oldest arrival, same wait — nothing new is said.
    let (status, body) = post_json(
        &client,
        &hub,
        &prompt_path,
        json!({"prompt": "prompt B", "commandId": "cmd-wb", "clientMessageId": "cm-wb"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    let _queued = recv_event(&mut client_ws, "prompt.queued").await;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(300);
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let Some(frame) = recv_json(&mut client_ws, remaining).await else {
            break;
        };
        let kind = frame["params"]["event"]["payload"]["type"]
            .as_str()
            .unwrap_or("");
        assert_ne!(
            kind, "prompt.wait_changed",
            "unchanged wait must not re-emit: {frame}"
        );
    }

    // A permission request holds the turn for the person.
    let mut asked = BerryEvent::new(
        "evt-wait-perm",
        &session_id,
        Channel::State,
        BerryEventPayload::PermissionRequested {
            request: berry_protocol::PermissionRequestRecord {
                request_id: "perm-wait".into(),
                turn_id: Some("turn_1".into()),
                tool_call_id: Some("call-wait".into()),
                kind: Some("approval".into()),
                title: Some("Bash".into()),
                ..Default::default()
            },
        },
    );
    asked.turn_id = Some("turn_1".into());
    asked.timestamp = 1_700_000_000_050;
    runner_send_event(&mut runner, "e-wait-perm", vec![asked]).await;
    let wait = recv_event(&mut client_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["reason"], "awaiting_user", "{wait}");
    assert_eq!(wait["payload"]["turnStartedAt"], turn_started_at, "{wait}");

    let mut answered = BerryEvent::new(
        "evt-wait-answered",
        &session_id,
        Channel::State,
        BerryEventPayload::PermissionResolved {
            request_id: "perm-wait".into(),
            option_id: Some("allow".into()),
            outcome: "approved".into(),
            resolved_by: Some("user".into()),
        },
    );
    answered.turn_id = Some("turn_1".into());
    answered.timestamp = 1_700_000_000_060;
    runner_send_event(&mut runner, "e-wait-answered", vec![answered]).await;
    let wait = recv_event(&mut client_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["reason"], "agent_turn", "{wait}");

    // The turn ends: A is dispatched to the runner while B stays queued
    // behind A's new turn placeholder. That placeholder has no start clock
    // yet (`turnStartedAt` null), and B waits on that turn (`agent_turn`).
    runner_send_event(
        &mut runner,
        "e-wait-end",
        vec![turn_ended(
            "evt-wait-end",
            &session_id,
            "turn_1",
            "completed",
        )],
    )
    .await;
    let wait = recv_event(&mut client_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["waiting"], true, "{wait}");
    assert_eq!(wait["payload"]["reason"], "agent_turn", "{wait}");
    assert!(wait["payload"]["turnStartedAt"].is_null(), "{wait}");
    assert!(wait["payload"]["attempts"].is_null(), "{wait}");
    let dispatched = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("runner receives the dispatched head prompt");
    assert_eq!(
        dispatched["params"]["clientMessageId"], "cm-wa",
        "{dispatched}"
    );
    let turn_2 = dispatched["params"]["turnId"]
        .as_str()
        .expect("turnId")
        .to_string();

    // The runner takes it: B now waits on the new turn's clock.
    let mut started_2 = turn_started("evt-wait-start-2", &session_id, &turn_2);
    started_2.timestamp = 1_700_000_000_200;
    runner_send_event(&mut runner, "e-wait-start-2", vec![started_2]).await;
    let wait = recv_event(&mut client_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["reason"], "agent_turn", "{wait}");
    assert_eq!(
        wait["payload"]["turnStartedAt"], 1_700_000_000_200i64,
        "{wait}"
    );

    // That turn ends: B is dispatched onto an empty queue — the wait clears.
    runner_send_event(
        &mut runner,
        "e-wait-end-2",
        vec![turn_ended(
            "evt-wait-end-2",
            &session_id,
            &turn_2,
            "completed",
        )],
    )
    .await;
    let wait = recv_event(&mut client_ws, "prompt.wait_changed").await;
    assert_eq!(wait["payload"]["waiting"], false, "{wait}");
    assert!(wait["payload"]["reason"].is_null(), "{wait}");

    db.cleanup().await;
}

/// `2.1-W1-05` / RC-P1 honesty: a runner that advertises `steer` for some
/// flavors is never asked `hub.steer` for a session whose adapter it cannot
/// steer (here claude) — the steer goes straight to cancel + dispatch, with
/// no failed steer round-trip and no lie in the capability.
#[tokio::test]
async fn steer_skips_hub_steer_for_a_flavor_the_runner_cannot_steer() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping steer_skips_hub_steer_for_a_flavor_the_runner_cannot_steer: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session =
        create_session(&client, &hub, json!({"machineId": "m1", "agent": "claude"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut hello = runner_hello("h1", "m1");
    hello["params"]["capabilities"] = json!({
        "test": true,
        "steer": true,
        "steeringAgents": ["codex", "dsh", "pi"]
    });
    let mut runner = connect_ws(&hub.ws_url("/ws/v1/runner"), Some(RUNNER_TOKEN))
        .await
        .expect("connect steering runner ws");
    send_json(&mut runner, &hello).await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("runner.hello response");
    assert!(resp.get("error").is_none(), "runner.hello failed: {resp}");
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    for (cm, cmd, text) in [("cm-d", "cmd-d", "prompt D"), ("cm-e", "cmd-e", "prompt E")] {
        let (status, body) = post_json(
            &client,
            &hub,
            &prompt_path,
            json!({"prompt": text, "commandId": cmd, "clientMessageId": cm}),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 202, "queue {cm}: {body}");
        let _ = recv_event(&mut client_ws, "prompt.queued").await;
    }

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-e/steer"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "steer cm-e: {body}");
    assert_eq!(body["state"], "steered");

    // The runner's first two commands are cancel + prompt — nothing between
    // them, and in particular no `hub.steer` for an adapter that cannot steer.
    let mut seen: Vec<String> = Vec::new();
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(!remaining.is_zero(), "timed out; saw {seen:?}");
        let Some(frame) = recv_json(&mut runner, remaining).await else {
            panic!("runner closed; saw {seen:?}");
        };
        let method = frame["method"].as_str().unwrap_or("").to_string();
        seen.push(method.clone());
        if method == "hub.command.prompt" {
            assert_eq!(frame["params"]["clientMessageId"], "cm-e", "{frame}");
            break;
        }
    }
    assert!(
        !seen.iter().any(|method| method == "hub.steer"),
        "hub.steer must not be tried for claude: {seen:?}"
    );
    assert_eq!(seen, vec!["hub.command.cancel", "hub.command.prompt"]);
    let _ = recv_event(&mut client_ws, "prompt.steered").await;

    db.cleanup().await;
}

#[tokio::test]
async fn live_steer_closes_its_queued_ledger_job_and_next_prompt_still_dispatches() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping live_steer_closes_its_queued_ledger_job_and_next_prompt_still_dispatches: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1", "agent": "codex"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner_with_caps(
        &hub,
        "m1",
        json!({"test": true, "steer": true, "steeringAgents": ["codex"]}),
    )
    .await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    runner_send_event(
        &mut runner,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws, "turn.started").await;

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "steer me", "commandId": "cmd-live", "clientMessageId": "cm-live"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;

    // Steer into the running turn: the hub asks the runner via `hub.steer`
    // and waits for its reply, so answer the request from the runner side.
    let steer_url = hub.url(&format!(
        "/api/v1/sessions/{session_id}/queue/cm-live/steer"
    ));
    let steer_task = tokio::spawn(async move {
        let resp = Client::new()
            .post(steer_url)
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({}))
            .send()
            .await
            .expect("steer request");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.expect("steer response");
        (status, body)
    });
    let steer_req = recv_until_method(&mut runner, "hub.steer", WAIT)
        .await
        .expect("hub.steer request");
    let request_id = steer_req["id"].as_str().expect("hub.steer id").to_string();
    send_json(
        &mut runner,
        &json!({"id": request_id, "result": {"ok": true}}),
    )
    .await;
    let (status, body) = steer_task.await.expect("steer task");
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["state"], "steered", "{body}");

    let job = db
        .store
        .find_turn_job_by_prompt(&session_id, "cm-live")
        .await
        .expect("ledger lookup")
        .expect("ledger job");
    match job.state {
        TurnJobState::Ended {
            outcome,
            started_at_ms,
            error_code,
            ..
        } => {
            assert_eq!(outcome, TurnJobOutcome::Completed);
            assert_eq!(started_at_ms, None);
            assert_eq!(error_code.as_deref(), Some("steered_into_active_turn"));
        }
        other => panic!("steered prompt job should be closed, got {other:?}"),
    }

    // A later prompt behind the same turn queues, and after the turn ends it
    // must dispatch: the steered prompt's closed job cannot block the head.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/prompt"),
        json!({"prompt": "next", "commandId": "cmd-next", "clientMessageId": "cm-next"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    assert_eq!(body["state"], "queued", "{body}");
    let _ = recv_event(&mut client_ws, "prompt.queued").await;
    runner_send_event(
        &mut runner,
        "e-end-1",
        vec![turn_ended("evt-end-1", &session_id, "turn_1", "completed")],
    )
    .await;
    let next = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("next prompt dispatched after the live-steered turn ends");
    assert_eq!(next["params"]["clientMessageId"], "cm-next");

    hub.abort();
    db.cleanup().await;
}
