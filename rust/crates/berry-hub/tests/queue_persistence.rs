//! Integration tests for the durable (MySQL-backed) M3 B3b prompt queue:
//! queue survives a hub restart and dispatches FIFO after a fresh runner
//! connects; cancelling the head skips it on `turn.ended`.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch};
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

async fn get_queue(client: &Client, hub: &Hub, session_id: &str) -> Value {
    let (status, body) = get_json(
        client,
        hub,
        &format!("/api/v1/sessions/{session_id}/queue"),
        Some(CLIENT_TOKEN),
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

// ---------------------------------------------------------------------------
// 1. Queue persists across a hub restart and dispatches FIFO on runner hello
// ---------------------------------------------------------------------------

#[tokio::test]
async fn queued_prompts_survive_hub_restart_and_dispatch_fifo() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping queued_prompts_survive_hub_restart_and_dispatch_fifo: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let client = Client::new();

    // ---- Hub instance 1: one active turn, two prompts queued in MySQL.
    let hub1 = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let session = create_session(
        &client,
        &hub1,
        json!({"machineId": "m1", "cwd": "/srv/queue-work"}),
    )
    .await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner1 = connect_runner(&hub1, "m1").await;
    let mut client_ws1 = connect_subscribed_client(&hub1, &session_id).await;

    runner_send_event(
        &mut runner1,
        "e-start-1",
        vec![turn_started("evt-start-1", &session_id, "turn_1")],
    )
    .await;
    let _ = recv_event(&mut client_ws1, "turn.started").await;

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    for (cm, cmd, text, cwd) in [
        ("cm-p1", "cmd-p1", "first persisted", Some("/work/one")),
        ("cm-p2", "cmd-p2", "second persisted", None),
    ] {
        let mut body = json!({
            "prompt": text,
            "commandId": cmd,
            "clientMessageId": cm,
        });
        if let Some(cwd) = cwd {
            body["cwd"] = json!(cwd);
        }
        let (status, body) =
            post_json(&client, &hub1, &prompt_path, body, Some(CLIENT_TOKEN)).await;
        assert_eq!(status, 202, "queue {cm}: {body}");
        assert_eq!(body["state"], "queued");
        let queued = recv_event(&mut client_ws1, "prompt.queued").await;
        assert_eq!(queued["payload"]["clientMessageId"], cm);
    }

    let before = get_queue(&client, &hub1, &session_id).await;
    let before_items = before["items"].as_array().unwrap().clone();
    assert_eq!(before_items.len(), 2, "queue before restart: {before}");
    assert_eq!(before_items[0]["clientMessageId"], "cm-p1");
    assert_eq!(before_items[1]["clientMessageId"], "cm-p2");

    // ---- Simulate hub restart: drop hub1 and every in-memory handle.
    let _ = runner1.send(WsMessage::Close(None)).await;
    drop(runner1);
    drop(client_ws1);
    hub1.abort();
    tokio::time::sleep(Duration::from_millis(100)).await;

    // ---- Hub instance 2: same database, brand-new AppState (empty memory).
    let hub2 = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let mut client_ws2 = connect_subscribed_client(&hub2, &session_id).await;

    // GET queue still returns both items with identical fields and order.
    let after = get_queue(&client, &hub2, &session_id).await;
    assert_eq!(
        after["items"], before["items"],
        "durable queue must survive hub restart"
    );
    let msgs = get_messages(&client, &hub2, &session_id).await;
    for id in ["cm-p1", "cm-p2"] {
        let m = msgs
            .iter()
            .find(|m| m["id"] == id)
            .unwrap_or_else(|| panic!("message {id} projected: {msgs:?}"));
        assert_eq!(m["deliveryState"], "queued");
    }

    // A fresh runner.hello (no active turn in hub2's memory) dispatches the head.
    let mut runner2 = connect_runner(&hub2, "m1").await;
    let cmd1 = recv_until_method(&mut runner2, "hub.command.prompt", WAIT)
        .await
        .expect("head dispatched after restart + runner.hello");
    assert_eq!(cmd1["params"]["commandId"], "cmd-p1");
    assert_eq!(cmd1["params"]["sessionId"], session_id);
    assert_eq!(cmd1["params"]["prompt"], "first persisted");
    assert_eq!(cmd1["params"]["clientMessageId"], "cm-p1");
    // H-01: queued prompt cwd is the session's cwd, never the client's
    // "/work/one" submitted with the prompt body.
    assert_eq!(cmd1["params"]["cwd"], "/srv/queue-work");

    let consumed1 = recv_event(&mut client_ws2, "prompt.consumed").await;
    assert_eq!(consumed1["payload"]["clientMessageId"], "cm-p1");
    assert_eq!(consumed1["payload"]["localId"], "cm-p1");

    let q = get_queue(&client, &hub2, &session_id).await;
    let items = q["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "queue after head dispatch: {q}");
    assert_eq!(items[0]["clientMessageId"], "cm-p2");
    let msgs = get_messages(&client, &hub2, &session_id).await;
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-p1").unwrap()["deliveryState"],
        "dispatched"
    );
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-p2").unwrap()["deliveryState"],
        "queued"
    );

    // turn_2 starts and ends -> the second persisted prompt dispatches.
    runner_send_event(
        &mut runner2,
        "e-start-2",
        vec![turn_started("evt-start-2", &session_id, "turn_2")],
    )
    .await;
    let _ = recv_event(&mut client_ws2, "turn.started").await;
    runner_send_event(
        &mut runner2,
        "e-end-2",
        vec![turn_ended("evt-end-2", &session_id, "turn_2", "completed")],
    )
    .await;
    let cmd2 = recv_until_method(&mut runner2, "hub.command.prompt", WAIT)
        .await
        .expect("second persisted prompt dispatched after turn_2 ended");
    assert_eq!(cmd2["params"]["commandId"], "cmd-p2");
    assert_eq!(cmd2["params"]["prompt"], "second persisted");
    assert_eq!(cmd2["params"]["clientMessageId"], "cm-p2");
    assert_eq!(cmd2["params"]["cwd"], "/srv/queue-work");
    let consumed2 = recv_event(&mut client_ws2, "prompt.consumed").await;
    assert_eq!(consumed2["payload"]["clientMessageId"], "cm-p2");

    let q = get_queue(&client, &hub2, &session_id).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");
    let msgs = get_messages(&client, &hub2, &session_id).await;
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-p2").unwrap()["deliveryState"],
        "dispatched"
    );

    // Ending turn_2's successor with an empty durable queue dispatches nothing.
    runner_send_event(
        &mut runner2,
        "e-start-3",
        vec![turn_started("evt-start-3", &session_id, "turn_3")],
    )
    .await;
    let _ = recv_event(&mut client_ws2, "turn.started").await;
    runner_send_event(
        &mut runner2,
        "e-end-3",
        vec![turn_ended("evt-end-3", &session_id, "turn_3", "completed")],
    )
    .await;
    assert!(
        recv_json(&mut runner2, Duration::from_millis(300))
            .await
            .is_none(),
        "empty queue must not dispatch a prompt"
    );

    hub2.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Cancelled head is skipped: turn.ended dispatches the next queued item
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cancelled_head_is_skipped_on_turn_ended() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping cancelled_head_is_skipped_on_turn_ended: BERRY_TEST_MYSQL_URL is not set"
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

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    for (cm, cmd, text) in [
        ("cm-h1", "cmd-h1", "head to cancel"),
        ("cm-h2", "cmd-h2", "next after cancel"),
        ("cm-h3", "cmd-h3", "last in queue"),
    ] {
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

    // Cancel the head while turn_1 is still active.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-h1/cancel"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "cancel head: {body}");
    assert_eq!(body["state"], "cancelled");
    let _ = recv_event(&mut client_ws, "prompt.cancelled").await;

    let q = get_queue(&client, &hub, &session_id).await;
    let ids: Vec<&str> = q["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| it["clientMessageId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["cm-h2", "cm-h3"], "queue after head cancel: {q}");

    // turn_1 ends -> skips cancelled cm-h1 and dispatches cm-h2.
    runner_send_event(
        &mut runner,
        "e-end-1",
        vec![turn_ended("evt-end-1", &session_id, "turn_1", "completed")],
    )
    .await;
    let cmd2 = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("next queued prompt dispatched after head cancel");
    assert_eq!(cmd2["params"]["commandId"], "cmd-h2");
    assert_eq!(cmd2["params"]["prompt"], "next after cancel");
    assert_eq!(cmd2["params"]["clientMessageId"], "cm-h2");
    let consumed2 = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed2["payload"]["clientMessageId"], "cm-h2");

    let q = get_queue(&client, &hub, &session_id).await;
    let ids: Vec<&str> = q["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|it| it["clientMessageId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["cm-h3"], "queue after dispatch: {q}");
    let msgs = get_messages(&client, &hub, &session_id).await;
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-h1").unwrap()["deliveryState"],
        "cancelled"
    );
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-h2").unwrap()["deliveryState"],
        "dispatched"
    );
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-h3").unwrap()["deliveryState"],
        "queued"
    );

    // turn_2 ends -> the remaining cm-h3 dispatches (never the cancelled head).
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
    let cmd3 = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("last queued prompt dispatched");
    assert_eq!(cmd3["params"]["commandId"], "cmd-h3");
    assert_eq!(cmd3["params"]["clientMessageId"], "cm-h3");
    let consumed3 = recv_event(&mut client_ws, "prompt.consumed").await;
    assert_eq!(consumed3["payload"]["clientMessageId"], "cm-h3");

    let q = get_queue(&client, &hub, &session_id).await;
    assert!(q["items"].as_array().unwrap().is_empty(), "queue: {q}");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Steer still works against durable rows (and messages stay consistent)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn steer_durable_queue_dispatches_immediately_and_removes_row() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping steer_durable_queue_dispatches_immediately_and_removes_row: BERRY_TEST_MYSQL_URL is not set"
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

    let prompt_path = format!("/api/v1/sessions/{session_id}/prompt");
    for (cm, cmd, text) in [
        ("cm-s1", "cmd-s1", "left alone"),
        ("cm-s2", "cmd-s2", "steer me"),
    ] {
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
        &format!("/api/v1/sessions/{session_id}/queue/cm-s2/steer"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "steer cm-s2: {body}");
    assert_eq!(body["clientMessageId"], "cm-s2");
    assert_eq!(body["state"], "steered");

    let cancel = recv_until_method(&mut runner, "hub.command.cancel", WAIT)
        .await
        .expect("steer cancel command");
    assert_eq!(cancel["params"]["reason"], "steer");
    let steer_cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("steered prompt command");
    assert_eq!(steer_cmd["params"]["commandId"], "cmd-s2");
    assert_eq!(steer_cmd["params"]["prompt"], "steer me");
    let steered = recv_event(&mut client_ws, "prompt.steered").await;
    assert_eq!(steered["payload"]["clientMessageId"], "cm-s2");

    // cm-s2's row is gone; cm-s1 remains the queue head.
    let q = get_queue(&client, &hub, &session_id).await;
    let items = q["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "queue after steer: {q}");
    assert_eq!(items[0]["clientMessageId"], "cm-s1");
    let msgs = get_messages(&client, &hub, &session_id).await;
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-s2").unwrap()["deliveryState"],
        "dispatched"
    );
    assert_eq!(
        msgs.iter().find(|m| m["id"] == "cm-s1").unwrap()["deliveryState"],
        "queued"
    );

    // Steer again on the removed id -> 409 not_queued.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{session_id}/queue/cm-s2/steer"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "steer removed: {body}");
    assert_eq!(body["error"]["code"], "not_queued");

    hub.abort();
    db.cleanup().await;
}
