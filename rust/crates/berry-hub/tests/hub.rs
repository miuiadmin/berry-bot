//! Integration tests for `berry-hub` (REST + WS runner/client flows).

mod common;

use std::time::Duration;

use berry_hub::ws_runner::{MAX_EVENT_PAYLOAD_BYTES, RUNNER_EVENT_MAX_BATCH};
use berry_hub::ws_util::WS_MAX_FRAME_BYTES;
use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use berry_store::{NewMachine, NewSession};
use common::*;
use futures_util::{SinkExt, StreamExt};
use reqwest::Client;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message as WsMessage;

const WAIT: Duration = Duration::from_secs(2);

fn delta_event(event_id: &str, session_id: &str, delta: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: delta.to_string(),
            revision: None,
        },
    )
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn create_session(client: &Client, hub: &Hub, body: Value) -> Value {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&body)
        .send()
        .await
        .expect("POST /sessions");
    assert!(
        resp.status().is_success(),
        "create session failed: {}",
        resp.status()
    );
    let body: Value = resp.json().await.expect("create session json");
    body["session"].clone()
}

async fn get_events(client: &Client, hub: &Hub, session_id: &str, after: Option<&str>) -> Value {
    let path = match after {
        Some(after) => format!("/api/v1/sessions/{session_id}/events?after={after}"),
        None => format!("/api/v1/sessions/{session_id}/events"),
    };
    let req = client.get(hub.url(&path)).bearer_auth(CLIENT_TOKEN);
    let resp = req.send().await.expect("GET events");
    assert_eq!(resp.status(), 200, "GET events status");
    resp.json().await.expect("GET events json")
}

async fn get_messages(client: &Client, hub: &Hub, session_id: &str) -> Vec<Value> {
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/messages")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET messages");
    assert_eq!(resp.status(), 200, "GET messages status");
    let body: Value = resp.json().await.expect("GET messages json");
    body["messages"].as_array().cloned().unwrap_or_default()
}

// ---------------------------------------------------------------------------
// 1. REST CRUD + health
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rest_crud_health() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping rest_crud_health: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // /health (no auth).
    let resp = client.get(hub.url("/health")).send().await.unwrap();
    assert_eq!(resp.status(), 200);
    let health: Value = resp.json().await.unwrap();
    assert_eq!(health["status"], "ok");
    assert_eq!(health["version"], "test-0.1.0");
    assert_eq!(health["protocolVersion"], 1);
    assert_eq!(health["apiVersion"], 1);
    assert_eq!(health["dbOk"], true);

    // Create session.
    let session = create_session(
        &client,
        &hub,
        json!({
            "sessionId": "sess-crud-1",
            "machineId": "m1",
            "tag": "demo",
            "agent": "claude",
            "model": "glm-5.4",
            "metadata": {"k": "v"}
        }),
    )
    .await;
    assert_eq!(session["id"], "sess-crud-1");
    assert_eq!(session["namespace"], "default");
    assert_eq!(session["machineId"], "m1");
    assert_eq!(session["tag"], "demo");
    assert_eq!(session["agent"], "claude");
    assert_eq!(session["model"], "glm-5.4");
    assert_eq!(session["metadata"]["k"], "v");

    // List sessions.
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let list: Value = resp.json().await.unwrap();
    let sessions = list["sessions"].as_array().expect("sessions array");
    assert!(sessions.iter().any(|s| s["id"] == "sess-crud-1"));

    // Get single session.
    let resp = client
        .get(hub.url("/api/v1/sessions/sess-crud-1"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let got: Value = resp.json().await.unwrap();
    assert_eq!(got["session"]["id"], "sess-crud-1");

    // PATCH title.
    let resp = client
        .patch(hub.url("/api/v1/sessions/sess-crud-1"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"title": "Renamed session"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let patched: Value = resp.json().await.unwrap();
    assert_eq!(patched["session"]["title"], "Renamed session");

    let resp = client
        .get(hub.url("/api/v1/sessions/sess-crud-1"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    let got: Value = resp.json().await.unwrap();
    assert_eq!(got["session"]["title"], "Renamed session");

    // 404 for unknown session (single + events + messages).
    for path in [
        "/api/v1/sessions/missing",
        "/api/v1/sessions/missing/events",
        "/api/v1/sessions/missing/messages",
    ] {
        let resp = client
            .get(hub.url(path))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 404, "path {path}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "session_not_found");
    }

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Runner -> client live flow + idempotency
// ---------------------------------------------------------------------------

#[tokio::test]
async fn runner_to_client_event_flow() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping runner_to_client_event_flow: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    let event = delta_event("evt_1", &session_id, "hello");
    send_json(&mut runner, &event_frame("e1", vec![event.clone()])).await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
    assert_eq!(resp["result"]["accepted"], 1);
    assert_eq!(resp["result"]["duplicates"], 0);

    let frame = recv_until_method(&mut client_ws, "hub.event", WAIT)
        .await
        .expect("hub.event");
    assert_eq!(frame["params"]["sessionId"], session_id);
    assert_eq!(frame["params"]["event"]["eventId"], "evt_1");
    assert_eq!(frame["params"]["event"]["seq"], 1);
    assert_eq!(frame["params"]["event"]["epoch"], 0);

    let events = get_events(&client, &hub, &session_id, None).await;
    assert_eq!(events["kind"], "events");
    assert_eq!(events["events"].as_array().unwrap().len(), 1);
    assert_eq!(events["events"][0]["eventId"], "evt_1");
    assert_eq!(events["events"][0]["seq"], 1);

    // Re-send the same eventId: deduplicated, no broadcast, still 1 event.
    send_json(&mut runner, &event_frame("e2", vec![event])).await;
    let resp = recv_response(&mut runner, "e2", WAIT)
        .await
        .expect("runner.event dedup response");
    assert_eq!(resp["result"]["accepted"], 0);
    assert_eq!(resp["result"]["duplicates"], 1);

    assert!(
        recv_json(&mut client_ws, Duration::from_millis(300))
            .await
            .is_none(),
        "duplicate event must not be broadcast"
    );

    let events = get_events(&client, &hub, &session_id, None).await;
    assert_eq!(events["events"].as_array().unwrap().len(), 1);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Cursor replay
// ---------------------------------------------------------------------------

#[tokio::test]
async fn cursor_replay() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping cursor_replay: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;

    // Append 3 events before any client subscribes (seq 1, 2, 3).
    let events = vec![
        delta_event("evt_1", &session_id, "one"),
        delta_event("evt_2", &session_id, "two"),
        delta_event("evt_3", &session_id, "three"),
    ];
    send_json(&mut runner, &event_frame("e1", events)).await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("batch response");
    assert_eq!(resp["result"]["accepted"], 3);
    assert_eq!(resp["result"]["duplicates"], 0);

    // Subscribe with after=0:1 -> replay seq 2, 3, then hub.subscribed.
    let mut client_ws = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("client ws");
    send_json(
        &mut client_ws,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": session_id, "after": {"epoch": 0, "seq": 1}}
        }),
    )
    .await;

    let first = recv_until_method(&mut client_ws, "hub.event", WAIT)
        .await
        .expect("replay event 2");
    assert_eq!(first["params"]["event"]["eventId"], "evt_2");
    assert_eq!(first["params"]["event"]["seq"], 2);
    let second = recv_until_method(&mut client_ws, "hub.event", WAIT)
        .await
        .expect("replay event 3");
    assert_eq!(second["params"]["event"]["eventId"], "evt_3");
    assert_eq!(second["params"]["event"]["seq"], 3);

    let subscribed = recv_until_method(&mut client_ws, "hub.subscribed", WAIT)
        .await
        .expect("hub.subscribed");
    assert_eq!(subscribed["params"]["sessionId"], session_id);
    assert_eq!(subscribed["params"]["cursor"]["epoch"], 0);
    assert_eq!(subscribed["params"]["cursor"]["seq"], 3);

    // No more replay frames after subscribed.
    assert!(
        recv_json(&mut client_ws, Duration::from_millis(200))
            .await
            .is_none()
    );

    // Subscribe with a stale epoch -> hub.snapshot-required, no subscription.
    send_json(
        &mut client_ws,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": session_id, "after": {"epoch": 9, "seq": 0}}
        }),
    )
    .await;
    let snap = recv_until_method(&mut client_ws, "hub.snapshot-required", WAIT)
        .await
        .expect("hub.snapshot-required");
    assert_eq!(snap["params"]["sessionId"], session_id);
    assert_eq!(snap["params"]["reason"], "epoch_changed");

    // REST equivalent: after=9:0 yields a snapshot_required batch.
    let events = get_events(&client, &hub, &session_id, Some("9:0")).await;
    assert_eq!(events["kind"], "snapshot_required");
    assert_eq!(events["reason"], "epoch_changed");

    // REST after=0:1 returns seq 2 and 3.
    let events = get_events(&client, &hub, &session_id, Some("0:1")).await;
    assert_eq!(events["kind"], "events");
    let list = events["events"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[0]["seq"], 2);
    assert_eq!(list[1]["seq"], 3);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. Session ownership isolation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn session_ownership_isolation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping session_ownership_isolation: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut client_ws = connect_subscribed_client(&hub, &session_id).await;

    // Runner m2 tries to push events for a session owned by m1.
    let mut runner_m2 = connect_runner(&hub, "m2").await;
    send_json(
        &mut runner_m2,
        &event_frame("e1", vec![delta_event("evt_bad", &session_id, "nope")]),
    )
    .await;
    let err = recv_until_method(&mut runner_m2, "hub.error", WAIT)
        .await
        .expect("hub.error session_not_owned");
    assert_eq!(err["params"]["code"], "session_not_owned");

    // Not persisted.
    let events = get_events(&client, &hub, &session_id, None).await;
    assert_eq!(events["kind"], "events");
    assert_eq!(events["events"].as_array().unwrap().len(), 0);

    // Not broadcast.
    assert!(
        recv_json(&mut client_ws, Duration::from_millis(300))
            .await
            .is_none(),
        "rejected event must not reach subscribers"
    );

    // The real owner m1 can still append and broadcast.
    let mut runner_m1 = connect_runner(&hub, "m1").await;
    send_json(
        &mut runner_m1,
        &event_frame("e2", vec![delta_event("evt_ok", &session_id, "yes")]),
    )
    .await;
    let resp = recv_response(&mut runner_m1, "e2", WAIT)
        .await
        .expect("m1 event response");
    assert_eq!(resp["result"]["accepted"], 1);

    let frame = recv_until_method(&mut client_ws, "hub.event", WAIT)
        .await
        .expect("hub.event from owner");
    assert_eq!(frame["params"]["event"]["eventId"], "evt_ok");

    let events = get_events(&client, &hub, &session_id, None).await;
    assert_eq!(events["events"].as_array().unwrap().len(), 1);
    assert_eq!(events["events"][0]["eventId"], "evt_ok");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 5. Prompt routing
// ---------------------------------------------------------------------------

#[tokio::test]
async fn prompt_routing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping prompt_routing: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    // Session with no machine assigned -> 409 runner_unavailable.
    let orphan = create_session(&client, &hub, json!({})).await;
    let orphan_id = orphan["id"].as_str().unwrap().to_string();
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{orphan_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hi"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "runner_unavailable");

    let mut runner = connect_runner(&hub, "m1").await;

    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "prompt": "hello world",
            "commandId": "cmd-1",
            "clientMessageId": "cm-1"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["commandId"], "cmd-1");
    assert_eq!(body["state"], "dispatched");

    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt");
    assert_eq!(cmd["params"]["commandId"], "cmd-1");
    assert_eq!(cmd["params"]["sessionId"], session_id);
    assert_eq!(cmd["params"]["prompt"], "hello world");
    assert_eq!(cmd["params"]["clientMessageId"], "cm-1");

    // Cancel also routes to the runner.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/cancel")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"commandId": "cmd-2", "reason": "user stop"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["commandId"], "cmd-2");
    let cancel = recv_until_method(&mut runner, "hub.command.cancel", WAIT)
        .await
        .expect("hub.command.cancel");
    assert_eq!(cancel["params"]["commandId"], "cmd-2");
    assert_eq!(cancel["params"]["sessionId"], session_id);
    assert_eq!(cancel["params"]["reason"], "user stop");

    // Disconnect the runner: a prompt written while the machine is offline
    // is accepted into the durable queue (not refused with 409) and handed
    // over on the machine's next hello.
    let _ = runner.send(WsMessage::Close(None)).await;
    drop(runner);

    let mut machine_offline = false;
    for _ in 0..100 {
        let machine = db
            .store
            .get_machine("m1")
            .await
            .unwrap()
            .expect("machine row");
        if machine.online_state == "offline" {
            machine_offline = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(machine_offline, "machine row marked offline");

    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "again", "clientMessageId": "cm-offline"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202, "an offline prompt is queued");
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["state"], "queued");
    assert_eq!(
        db.store.count_queued_prompts(&session_id).await.unwrap(),
        1,
        "the prompt is in the durable queue"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 5b. Permission decision routing
// ---------------------------------------------------------------------------

#[tokio::test]
async fn permission_routing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping permission_routing: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    // Unauthenticated -> 401.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/permissions/perm-1")))
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "unauthorized");

    // Runner token must not open client REST endpoints.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/permissions/perm-1")))
        .bearer_auth(RUNNER_TOKEN)
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // Unknown session -> 404 session_not_found.
    let resp = client
        .post(hub.url("/api/v1/sessions/does-not-exist/permissions/perm-1"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "session_not_found");

    // No online runner yet -> 409 runner_unavailable.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/permissions/perm-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "runner_unavailable");

    // Session with no machine assigned -> 409 runner_unavailable.
    let orphan = create_session(&client, &hub, json!({})).await;
    let orphan_id = orphan["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{orphan_id}/permissions/perm-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"optionId": "allow"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "runner_unavailable");

    // Explicit commandId + optionId + payload -> 202 and runner notification.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/permissions/perm-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "commandId": "cmd-perm-1",
            "optionId": "allow",
            "payload": {"via": "test"}
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["commandId"], "cmd-perm-1");
    assert_eq!(body["state"], "dispatched");

    let cmd = recv_until_method(&mut runner, "hub.command.respond_permission", WAIT)
        .await
        .expect("hub.command.respond_permission");
    assert_eq!(cmd["params"]["commandId"], "cmd-perm-1");
    assert_eq!(cmd["params"]["sessionId"], session_id);
    assert_eq!(cmd["params"]["requestId"], "perm-1");
    assert_eq!(cmd["params"]["optionId"], "allow");
    assert_eq!(cmd["params"]["payload"]["via"], "test");

    // Omitted commandId is generated; omitted optionId/payload arrive null.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{session_id}/permissions/perm-2")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let body: Value = resp.json().await.unwrap();
    let generated = body["commandId"].as_str().expect("generated commandId");
    assert!(
        generated.starts_with("cmd_"),
        "generated commandId: {generated}"
    );
    assert_eq!(body["state"], "dispatched");

    let cmd = recv_until_method(&mut runner, "hub.command.respond_permission", WAIT)
        .await
        .expect("second hub.command.respond_permission");
    assert_eq!(cmd["params"]["commandId"], generated);
    assert_eq!(cmd["params"]["sessionId"], session_id);
    assert_eq!(cmd["params"]["requestId"], "perm-2");
    assert!(cmd["params"]["optionId"].is_null());
    assert!(cmd["params"]["payload"].is_null());

    // Runner disconnect -> 409 runner_unavailable.
    let _ = runner.send(WsMessage::Close(None)).await;
    drop(runner);
    let mut gone = false;
    for _ in 0..100 {
        let resp = client
            .post(hub.url(&format!("/api/v1/sessions/{session_id}/permissions/perm-1")))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"optionId": "allow"}))
            .send()
            .await
            .unwrap();
        if resp.status() == 409 {
            let body: Value = resp.json().await.unwrap();
            assert_eq!(body["error"]["code"], "runner_unavailable");
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        gone,
        "expected 409 runner_unavailable after runner disconnect"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 5c. Question answer routing
// ---------------------------------------------------------------------------

#[tokio::test]
async fn question_routing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping question_routing: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let q_path = |sid: &str, rid: &str| format!("/api/v1/sessions/{sid}/questions/{rid}");

    // Unauthenticated -> 401.
    let resp = client
        .post(hub.url(&q_path(&session_id, "q-1")))
        .json(&json!({"answers": {"choice": "A"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "unauthorized");

    // Runner token must not open client REST endpoints.
    let resp = client
        .post(hub.url(&q_path(&session_id, "q-1")))
        .bearer_auth(RUNNER_TOKEN)
        .json(&json!({"answers": {"choice": "A"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // Unknown session -> 404 session_not_found.
    let resp = client
        .post(hub.url(&q_path("does-not-exist", "q-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"answers": {"choice": "A"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "session_not_found");

    // No online runner yet -> 409 runner_unavailable.
    let resp = client
        .post(hub.url(&q_path(&session_id, "q-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"answers": {"choice": "A"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "runner_unavailable");

    // Session with no machine assigned -> 409 runner_unavailable.
    let orphan = create_session(&client, &hub, json!({})).await;
    let orphan_id = orphan["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;
    let resp = client
        .post(hub.url(&q_path(&orphan_id, "q-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"answers": {"choice": "A"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 409);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "runner_unavailable");

    // Blank requestId -> 400.
    let resp = client
        .post(hub.url(&q_path(&session_id, "%20")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"answers": {"choice": "A"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid_request_id");

    // Explicit commandId + answers -> 202 and runner notification.
    let resp = client
        .post(hub.url(&q_path(&session_id, "q-1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "commandId": "cmd-q-1",
            "answers": {"choice": "A"}
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["commandId"], "cmd-q-1");
    assert_eq!(body["state"], "dispatched");

    let cmd = recv_until_method(&mut runner, "hub.command.respond_question", WAIT)
        .await
        .expect("hub.command.respond_question");
    assert_eq!(cmd["params"]["commandId"], "cmd-q-1");
    assert_eq!(cmd["params"]["sessionId"], session_id);
    assert_eq!(cmd["params"]["requestId"], "q-1");
    assert_eq!(cmd["params"]["answers"]["choice"], "A");

    // Omitted commandId is generated; omitted answers arrives null (decline).
    let resp = client
        .post(hub.url(&q_path(&session_id, "q-2")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let body: Value = resp.json().await.unwrap();
    let generated = body["commandId"].as_str().expect("generated commandId");
    assert!(
        generated.starts_with("cmd_"),
        "generated commandId: {generated}"
    );
    assert_eq!(body["state"], "dispatched");

    let cmd = recv_until_method(&mut runner, "hub.command.respond_question", WAIT)
        .await
        .expect("second hub.command.respond_question");
    assert_eq!(cmd["params"]["commandId"], generated);
    assert_eq!(cmd["params"]["sessionId"], session_id);
    assert_eq!(cmd["params"]["requestId"], "q-2");
    assert!(cmd["params"]["answers"].is_null());

    // User in another namespace sees the session as nonexistent -> 404.
    let resp = client
        .post(hub.url("/api/v1/auth/register"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "username": "bob",
            "password": "password123",
            "namespace": "ns-b"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let resp = client
        .post(hub.url("/api/v1/auth/login"))
        .json(&json!({"username": "bob", "password": "password123"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let bob_token = resp.json::<Value>().await.unwrap()["accessToken"]
        .as_str()
        .unwrap()
        .to_string();
    let ns_a_session = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-ns-a-q", "machineId": "m-a", "namespace": "ns-a"}),
    )
    .await;
    assert_eq!(ns_a_session["namespace"], "ns-a");
    let resp = client
        .post(hub.url(&q_path("sess-ns-a-q", "q-1")))
        .bearer_auth(&bob_token)
        .json(&json!({"answers": {"choice": "A"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "session_not_found");

    // Runner disconnect -> 409 runner_unavailable.
    let _ = runner.send(WsMessage::Close(None)).await;
    drop(runner);
    let mut gone = false;
    for _ in 0..100 {
        let resp = client
            .post(hub.url(&q_path(&session_id, "q-3")))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"answers": {"choice": "A"}}))
            .send()
            .await
            .unwrap();
        if resp.status() == 409 {
            let body: Value = resp.json().await.unwrap();
            assert_eq!(body["error"]["code"], "runner_unavailable");
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        gone,
        "expected 409 runner_unavailable after runner disconnect"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 6. Message projection
// ---------------------------------------------------------------------------

#[tokio::test]
async fn message_projection() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping message_projection: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;

    // Runner emits a message.settled event -> assistant message projection.
    let mut settled = BerryEvent::new(
        "evt_settle",
        &session_id,
        Channel::Transcript,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text("stream-1"),
            item_id: Some("item_1".to_string()),
            final_text: "The answer".to_string(),
            supersedes_stream_id: None,
        },
    );
    settled.timestamp = 1_700_000_000_123;
    send_json(&mut runner, &event_frame("e1", vec![settled])).await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("settled response");
    assert_eq!(resp["result"]["accepted"], 1);

    let messages = get_messages(&client, &hub, &session_id).await;
    let assistant = messages
        .iter()
        .find(|m| m["id"] == "item_1")
        .expect("assistant message projected");
    assert_eq!(assistant["sessionId"], session_id);
    assert_eq!(assistant["role"], "assistant");
    assert_eq!(assistant["content"]["type"], "text");
    assert_eq!(assistant["content"]["text"], "The answer");
    assert_eq!(assistant["createdAt"].as_i64(), Some(1_700_000_000_123));
    assert_eq!(assistant["deliveryState"], "queued");
    assert_eq!(assistant["seq"], 1);

    // POST prompt -> user message projection keyed by clientMessageId.
    for _ in 0..2 {
        let resp = client
            .post(hub.url(&format!("/api/v1/sessions/{session_id}/prompt")))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"prompt": "hi from client", "clientMessageId": "cm-1"}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 202);
    }

    let messages = get_messages(&client, &hub, &session_id).await;
    let user_msgs: Vec<&Value> = messages.iter().filter(|m| m["id"] == "cm-1").collect();
    assert_eq!(user_msgs.len(), 1, "prompt projection must be idempotent");
    let user = user_msgs[0];
    assert_eq!(user["sessionId"], session_id);
    assert_eq!(user["localId"], "cm-1");
    assert_eq!(user["role"], "user");
    assert_eq!(user["content"]["type"], "text");
    assert_eq!(user["content"]["text"], "hi from client");
    assert!(user["createdAt"].as_i64().unwrap_or(0) > 0);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 7. Auth required
// ---------------------------------------------------------------------------

#[tokio::test]
async fn auth_required() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping auth_required: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // REST without / with wrong / with crossed tokens -> 401.
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "unauthorized");

    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth("wrong-token")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // Runner token must not open client REST endpoints.
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth(RUNNER_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // POST also requires auth.
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // /health stays unauthenticated.
    let resp = client.get(hub.url("/health")).send().await.unwrap();
    assert_eq!(resp.status(), 200);

    // WS runner: missing / wrong / client token -> 401.
    for token in [None, Some("wrong-token"), Some(CLIENT_TOKEN)] {
        match connect_ws(&hub.ws_url("/ws/v1/runner"), token).await {
            Err(WsConnectError::Http(401)) => {}
            other => panic!(
                "runner ws token {token:?} expected 401, got {:?}",
                other.err()
            ),
        }
    }

    // WS client: missing / wrong / runner token -> 401.
    for token in [None, Some("wrong-token"), Some(RUNNER_TOKEN)] {
        match connect_ws(&hub.ws_url("/ws/v1/client"), token).await {
            Err(WsConnectError::Http(401)) => {}
            other => panic!(
                "client ws token {token:?} expected 401, got {:?}",
                other.err()
            ),
        }
    }

    // Query-param auth works for WS.
    let query_url = format!("{}?token={}", hub.ws_url("/ws/v1/runner"), RUNNER_TOKEN);
    let mut runner = connect_ws(&query_url, None)
        .await
        .expect("runner ws via ?token=");
    send_json(&mut runner, &runner_hello("h1", "m1")).await;
    let resp = recv_response(&mut runner, "h1", WAIT)
        .await
        .expect("hello via query token");
    assert!(resp.get("error").is_none());
    drop(runner);

    // Correct token on client WS works (client.ping -> hub.pong).
    let mut client_ws = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("client ws with token");
    send_json(&mut client_ws, &json!({"method": "client.ping"})).await;
    let pong = recv_until_method(&mut client_ws, "hub.pong", WAIT)
        .await
        .expect("hub.pong");
    assert_eq!(pong["method"], "hub.pong");
    drop(client_ws);

    // Unconfigured tokens: endpoints must deny, never allow anonymous.
    let open_hub = Hub::start(db.store.clone(), None, None).await;
    let resp = client
        .get(open_hub.url("/api/v1/sessions"))
        .bearer_auth("anything")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
    let resp = client
        .get(open_hub.url("/api/v1/sessions"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
    match connect_ws(&open_hub.ws_url("/ws/v1/runner"), Some("anything")).await {
        Err(WsConnectError::Http(401)) => {}
        other => panic!("unconfigured runner ws expected 401, got {:?}", other.err()),
    }
    match connect_ws(&open_hub.ws_url("/ws/v1/client"), Some("anything")).await {
        Err(WsConnectError::Http(401)) => {}
        other => panic!("unconfigured client ws expected 401, got {:?}", other.err()),
    }
    open_hub.abort();

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// Bonus: runner replacement, heartbeat, unknown method tolerance
// ---------------------------------------------------------------------------

#[tokio::test]
async fn runner_replacement_and_tolerance() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping runner_replacement_and_tolerance: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner1 = connect_runner(&hub, "m1").await;
    // Heartbeat keeps the machine online.
    send_json(
        &mut runner1,
        &json!({"id": "hb1", "method": "runner.heartbeat", "params": {"machineId": "m1"}}),
    )
    .await;
    let hb = recv_response(&mut runner1, "hb1", WAIT)
        .await
        .expect("heartbeat response");
    assert_eq!(hb["result"]["ok"], true);

    // Unknown method gets a method_not_found response, connection stays usable.
    send_json(
        &mut runner1,
        &json!({"id": "u1", "method": "runner.nope", "params": {}}),
    )
    .await;
    let unknown = recv_response(&mut runner1, "u1", WAIT)
        .await
        .expect("method_not_found");
    assert_eq!(unknown["error"]["code"], "method_not_found");

    // Invalid JSON frame does not crash the connection.
    runner1
        .send(WsMessage::Text("not-json{".to_string().into()))
        .await
        .unwrap();
    let err = recv_until_method(&mut runner1, "hub.error", WAIT)
        .await
        .expect("invalid_frame error");
    assert_eq!(err["params"]["code"], "invalid_frame");

    // New connection for the same machine replaces the old one.
    let mut runner2 = connect_runner(&hub, "m1").await;
    // Old connection receives an error notification and is then closed.
    let note = recv_until_method(&mut runner1, "hub.error", WAIT).await;
    assert_eq!(
        note.expect("replaced notice")["params"]["code"],
        "connection_replaced"
    );
    // And old connection stops receiving frames.
    assert!(
        recv_json(&mut runner1, Duration::from_millis(300))
            .await
            .is_none()
    );
    drop(runner1);

    // New connection works and machine is still online.
    send_json(
        &mut runner2,
        &event_frame("e1", vec![delta_event("evt_r2", &session_id, "from-r2")]),
    )
    .await;
    let resp = recv_response(&mut runner2, "e1", WAIT)
        .await
        .expect("runner2 event response");
    assert_eq!(resp["result"]["accepted"], 1);

    let machine = db
        .store
        .get_machine("m1")
        .await
        .unwrap()
        .expect("machine row");
    assert_eq!(machine.online_state, "online");

    // command receipt is accepted.
    send_json(
        &mut runner2,
        &json!({
            "id": "rc1",
            "method": "runner.command.receipt",
            "params": {"commandId": "cmd-x", "state": "applied"}
        }),
    )
    .await;
    let rc = recv_response(&mut runner2, "rc1", WAIT)
        .await
        .expect("receipt response");
    assert_eq!(rc["result"]["ok"], true);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 9. SSE client stream (M2): replay + live
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct SseFrame {
    event: Option<String>,
    data: Option<String>,
}

/// Minimal incremental SSE parser over a chunked reqwest response.
struct SseReader {
    resp: reqwest::Response,
    buf: String,
}

impl SseReader {
    fn new(resp: reqwest::Response) -> Self {
        Self {
            resp,
            buf: String::new(),
        }
    }

    /// Wait up to `timeout` for the next real SSE event (comment-only
    /// keep-alives are skipped). Returns `None` on timeout or stream end.
    async fn next_frame(&mut self, timeout: Duration) -> Option<SseFrame> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(frame) = self.take_frame() {
                return Some(frame);
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            match tokio::time::timeout(remaining, self.resp.chunk()).await {
                Ok(Ok(Some(bytes))) => {
                    self.buf.push_str(&String::from_utf8_lossy(&bytes));
                }
                _ => return None,
            }
        }
    }

    fn take_frame(&mut self) -> Option<SseFrame> {
        loop {
            let sep = self.buf.find("\n\n")?;
            let raw: String = self.buf[..sep].to_string();
            self.buf.drain(..sep + 2);
            let mut event = None;
            let mut data = None;
            for line in raw.lines() {
                let line = line.strip_suffix('\r').unwrap_or(line);
                if line.is_empty() || line.starts_with(':') {
                    continue;
                }
                if let Some(rest) = line.strip_prefix("event:") {
                    event = Some(rest.trim().to_string());
                } else if let Some(rest) = line.strip_prefix("data:") {
                    data = Some(rest.trim_start().to_string());
                }
            }
            if event.is_some() || data.is_some() {
                return Some(SseFrame { event, data });
            }
        }
    }

    /// Assert the stream ends (chunked body terminator) within `timeout`.
    async fn closed_within(&mut self, timeout: Duration) -> bool {
        self.buf.is_empty()
            && matches!(
                tokio::time::timeout(timeout, self.resp.chunk()).await,
                Ok(Ok(None))
            )
    }
}

fn parse_sse_event(frame: &SseFrame) -> Value {
    let data = frame.data.as_deref().expect("SSE frame must carry data");
    serde_json::from_str(data).expect("SSE data must be JSON")
}

#[tokio::test]
async fn sse_replay_and_live() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping sse_replay_and_live: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    send_json(
        &mut runner,
        &event_frame(
            "e1",
            vec![
                delta_event("evt_1", &session_id, "one"),
                delta_event("evt_2", &session_id, "two"),
            ],
        ),
    )
    .await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("append 2 events");
    assert_eq!(resp["result"]["accepted"], 2);

    // Open SSE without `after`: replay from the start of the epoch.
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/events/stream")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("SSE connect");
    assert_eq!(resp.status(), 200, "SSE status");
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        content_type.starts_with("text/event-stream"),
        "content-type: {content_type}"
    );
    assert_eq!(
        resp.headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );
    let mut sse = SseReader::new(resp);

    // Replay: seq 1 and 2 as `event: berry-event` frames.
    for (event_id, seq) in [("evt_1", 1), ("evt_2", 2)] {
        let frame = sse
            .next_frame(WAIT)
            .await
            .expect("replay SSE frame must arrive");
        assert_eq!(frame.event.as_deref(), Some("berry-event"));
        let ev = parse_sse_event(&frame);
        assert_eq!(ev["eventId"], event_id);
        assert_eq!(ev["seq"], seq);
        assert_eq!(ev["epoch"], 0);
        assert_eq!(ev["sessionId"], session_id);
        assert_eq!(ev["payload"]["type"], "message.delta");
    }

    // Live: append seq 3 through the runner WS; hub broadcasts to subscribers
    // and the SSE connection translates `hub.event` into a berry-event frame.
    send_json(
        &mut runner,
        &event_frame("e2", vec![delta_event("evt_3", &session_id, "three")]),
    )
    .await;
    let resp = recv_response(&mut runner, "e2", WAIT)
        .await
        .expect("append 3rd event");
    assert_eq!(resp["result"]["accepted"], 1);

    let frame = sse
        .next_frame(WAIT)
        .await
        .expect("live SSE frame must arrive");
    assert_eq!(frame.event.as_deref(), Some("berry-event"));
    let ev = parse_sse_event(&frame);
    assert_eq!(ev["eventId"], "evt_3");
    assert_eq!(ev["seq"], 3);
    assert_eq!(ev["payload"]["delta"], "three");

    // `?token=` query auth + `after=0:1` cursor: replays only seq 2 and 3.
    let resp = client
        .get(hub.url(&format!(
            "/api/v1/sessions/{session_id}/events/stream?after=0:1&token={CLIENT_TOKEN}"
        )))
        .send()
        .await
        .expect("SSE connect via query token");
    assert_eq!(resp.status(), 200);
    let mut sse2 = SseReader::new(resp);
    for (event_id, seq) in [("evt_2", 2), ("evt_3", 3)] {
        let frame = sse2
            .next_frame(WAIT)
            .await
            .expect("SSE after=0:1 replay frame");
        assert_eq!(frame.event.as_deref(), Some("berry-event"));
        let ev = parse_sse_event(&frame);
        assert_eq!(ev["eventId"], event_id);
        assert_eq!(ev["seq"], seq);
    }

    drop(sse);
    drop(sse2);
    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 10. SSE snapshot-required (stale epoch / out-of-range cursor / Last-Event-ID)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn sse_snapshot_required() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping sse_snapshot_required: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    send_json(
        &mut runner,
        &event_frame("e1", vec![delta_event("evt_1", &session_id, "one")]),
    )
    .await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("append event");
    assert_eq!(resp["result"]["accepted"], 1);

    // Stale epoch -> single snapshot-required frame, then the stream ends.
    let resp = client
        .get(hub.url(&format!(
            "/api/v1/sessions/{session_id}/events/stream?after=9:0"
        )))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("SSE connect after=9:0");
    assert_eq!(resp.status(), 200);
    let mut sse = SseReader::new(resp);
    let frame = sse.next_frame(WAIT).await.expect("snapshot-required frame");
    assert_eq!(frame.event.as_deref(), Some("snapshot-required"));
    let payload = parse_sse_event(&frame);
    assert_eq!(payload["sessionId"], session_id);
    assert_eq!(payload["reason"], "epoch_changed");
    assert!(
        sse.closed_within(WAIT).await,
        "SSE stream must end after snapshot-required"
    );

    // Out-of-range seq on the right epoch -> snapshot-required and close.
    let resp = client
        .get(hub.url(&format!(
            "/api/v1/sessions/{session_id}/events/stream?after=0:99"
        )))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("SSE connect after=0:99");
    assert_eq!(resp.status(), 200);
    let mut sse = SseReader::new(resp);
    let frame = sse
        .next_frame(WAIT)
        .await
        .expect("cursor_out_of_range frame");
    assert_eq!(frame.event.as_deref(), Some("snapshot-required"));
    let payload = parse_sse_event(&frame);
    assert_eq!(payload["sessionId"], session_id);
    assert_eq!(payload["reason"], "cursor_out_of_range");
    assert!(sse.closed_within(WAIT).await);

    // `Last-Event-ID` header is honoured as `after` when the query omits it.
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/events/stream")))
        .bearer_auth(CLIENT_TOKEN)
        .header("Last-Event-ID", "9:0")
        .send()
        .await
        .expect("SSE connect with Last-Event-ID");
    assert_eq!(resp.status(), 200);
    let mut sse = SseReader::new(resp);
    let frame = sse
        .next_frame(WAIT)
        .await
        .expect("snapshot-required from Last-Event-ID");
    assert_eq!(frame.event.as_deref(), Some("snapshot-required"));
    let payload = parse_sse_event(&frame);
    assert_eq!(payload["reason"], "epoch_changed");
    assert!(sse.closed_within(WAIT).await);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 11. SSE auth + validation errors
// ---------------------------------------------------------------------------

#[tokio::test]
async fn sse_auth() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping sse_auth: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let stream_path = format!("/api/v1/sessions/{session_id}/events/stream");

    // Missing / wrong / runner token -> 401 JSON error.
    for token in [None, Some("wrong-token"), Some(RUNNER_TOKEN)] {
        let mut req = client.get(hub.url(&stream_path));
        if let Some(token) = token {
            req = req.bearer_auth(token);
        }
        let resp = req.send().await.unwrap();
        assert_eq!(resp.status(), 401, "token {token:?}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "unauthorized");
    }

    // Unknown session -> 404 JSON error (with valid client token).
    let resp = client
        .get(hub.url("/api/v1/sessions/missing/events/stream"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "session_not_found");

    // Malformed cursor -> 400 invalid_cursor.
    let resp = client
        .get(hub.url(&format!("{stream_path}?after=not-a-cursor")))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid_cursor");

    // Valid `?token=` query opens the stream.
    let resp = client
        .get(hub.url(&format!("{stream_path}?token={CLIENT_TOKEN}")))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(content_type.starts_with("text/event-stream"));
    drop(resp);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 12. Snapshot endpoint
// ---------------------------------------------------------------------------

async fn get_snapshot(
    client: &Client,
    hub: &Hub,
    session_id: &str,
    query: Option<&str>,
) -> reqwest::Response {
    let path = match query {
        Some(q) => format!("/api/v1/sessions/{session_id}/snapshot?{q}"),
        None => format!("/api/v1/sessions/{session_id}/snapshot"),
    };
    client
        .get(hub.url(&path))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("GET snapshot")
}

#[tokio::test]
async fn snapshot_endpoint() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping snapshot_endpoint: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let session_id = session["id"].as_str().unwrap().to_string();

    let mut runner = connect_runner(&hub, "m1").await;
    let events: Vec<BerryEvent> = (1..=5)
        .map(|i| delta_event(&format!("evt_{i}"), &session_id, &format!("d{i}")))
        .collect();
    send_json(&mut runner, &event_frame("e1", events)).await;
    let resp = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("append 5 events");
    assert_eq!(resp["result"]["accepted"], 5);

    // Default limit (200) returns every event plus the head cursor.
    let resp = get_snapshot(&client, &hub, &session_id, None).await;
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["session"]["id"], session_id);
    assert_eq!(body["session"]["machineId"], "m1");
    assert_eq!(body["session"]["epoch"], 0);
    assert_eq!(body["session"]["lastSeq"], 5);
    assert_eq!(body["cursor"], json!({"epoch": 0, "seq": 5}));
    let recent = body["recentEvents"].as_array().expect("recentEvents array");
    assert_eq!(recent.len(), 5);
    for (idx, event) in recent.iter().enumerate() {
        let n = idx as i64 + 1;
        assert_eq!(event["eventId"], format!("evt_{n}"));
        assert_eq!(event["seq"], n);
        assert_eq!(event["epoch"], 0);
        assert_eq!(event["sessionId"], session_id);
        assert_eq!(event["payload"]["type"], "message.delta");
        assert_eq!(event["payload"]["delta"], format!("d{n}"));
    }

    // limit=2 -> only the last two events, cursor still at the session head.
    let resp = get_snapshot(&client, &hub, &session_id, Some("limit=2")).await;
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["session"]["lastSeq"], 5);
    assert_eq!(body["cursor"], json!({"epoch": 0, "seq": 5}));
    let recent = body["recentEvents"].as_array().expect("recentEvents array");
    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0]["eventId"], "evt_4");
    assert_eq!(recent[0]["seq"], 4);
    assert_eq!(recent[1]["eventId"], "evt_5");
    assert_eq!(recent[1]["seq"], 5);

    // limit=1 -> single newest event.
    let resp = get_snapshot(&client, &hub, &session_id, Some("limit=1")).await;
    let body: Value = resp.json().await.unwrap();
    let recent = body["recentEvents"].as_array().expect("recentEvents array");
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0]["seq"], 5);
    assert_eq!(body["cursor"], json!({"epoch": 0, "seq": 5}));

    // Session with no events: empty recentEvents, cursor {epoch: 0, seq: 0}.
    let empty = create_session(&client, &hub, json!({"machineId": "m1"})).await;
    let empty_id = empty["id"].as_str().unwrap().to_string();
    let resp = get_snapshot(&client, &hub, &empty_id, None).await;
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["session"]["id"], empty_id);
    assert_eq!(body["session"]["lastSeq"], 0);
    assert_eq!(body["cursor"], json!({"epoch": 0, "seq": 0}));
    assert_eq!(body["recentEvents"].as_array().unwrap().len(), 0);

    // Unknown session -> 404; missing token -> 401.
    let resp = get_snapshot(&client, &hub, "missing", None).await;
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "session_not_found");

    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{session_id}/snapshot")))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 13. Machines list + single machine endpoints
// ---------------------------------------------------------------------------

#[tokio::test]
async fn machines_endpoint() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping machines_endpoint: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Auth required (client token): missing / runner token -> 401.
    let resp = client
        .get(hub.url("/api/v1/machines"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
    let resp = client
        .get(hub.url("/api/v1/machines"))
        .bearer_auth(RUNNER_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);

    // Empty registry before any runner connects.
    let resp = client
        .get(hub.url("/api/v1/machines"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["machines"].as_array().unwrap().len(), 0);

    // runner.hello registers the machine as online.
    let _runner = connect_runner(&hub, "m1").await;

    // An offline machine in another namespace, inserted directly.
    db.store
        .upsert_machine(NewMachine {
            id: "m2".to_string(),
            namespace: Some("other".to_string()),
            name: Some("Box 2".to_string()),
            runner_version: Some("v2".to_string()),
            capabilities: Some(json!({"gpu": false})),
            online: false,
        })
        .await
        .expect("upsert m2");

    let resp = client
        .get(hub.url("/api/v1/machines"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    let machines = body["machines"].as_array().expect("machines array");
    assert_eq!(machines.len(), 2, "machines: {body}");

    let m1 = machines
        .iter()
        .find(|m| m["id"] == "m1")
        .expect("m1 listed");
    assert_eq!(m1["namespace"], "default");
    assert!(m1["name"].is_null());
    assert_eq!(m1["runnerVersion"], "test-runner-0.1.0");
    assert_eq!(m1["capabilities"], json!({"test": true}));
    assert_eq!(m1["onlineState"], "online");
    assert!(m1["lastSeenAt"].is_i64(), "lastSeenAt: {m1}");
    assert!(m1["createdAt"].is_i64());
    assert!(m1["updatedAt"].is_i64());

    let m2 = machines
        .iter()
        .find(|m| m["id"] == "m2")
        .expect("m2 listed");
    assert_eq!(m2["namespace"], "other");
    assert_eq!(m2["name"], "Box 2");
    assert_eq!(m2["runnerVersion"], "v2");
    assert_eq!(m2["capabilities"], json!({"gpu": false}));
    assert_eq!(m2["onlineState"], "offline");

    // Namespace filter.
    let resp = client
        .get(hub.url("/api/v1/machines?namespace=other"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    let body: Value = resp.json().await.unwrap();
    let machines = body["machines"].as_array().unwrap();
    assert_eq!(machines.len(), 1);
    assert_eq!(machines[0]["id"], "m2");

    // Single machine endpoint.
    let resp = client
        .get(hub.url("/api/v1/machines/m1"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["machine"]["id"], "m1");
    assert_eq!(body["machine"]["onlineState"], "online");
    assert_eq!(body["machine"]["capabilities"], json!({"test": true}));

    let resp = client
        .get(hub.url("/api/v1/machines/missing"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "machine_not_found");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 14. H-01 / L-08: prompt cwd+field validation; L-04 patch; L-05 ids
// ---------------------------------------------------------------------------

#[tokio::test]
async fn prompt_ignores_client_cwd_and_validates_fields() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping prompt_ignores_client_cwd_and_validates_fields: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let mut runner = connect_runner(&hub, "m-cwd").await;

    let s1 = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-cwd-1", "machineId": "m-cwd", "cwd": "/srv/work"}),
    )
    .await;
    let s2 = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-cwd-2", "machineId": "m-cwd", "cwd": "/srv/other"}),
    )
    .await;
    let sid1 = s1["id"].as_str().unwrap();
    let sid2 = s2["id"].as_str().unwrap();

    // REST prompt with a client cwd "/etc" -> runner receives session cwd.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid1}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hello", "cwd": "/etc"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt (REST)");
    assert_eq!(cmd["params"]["sessionId"], sid1);
    assert_eq!(cmd["params"]["cwd"], "/srv/work");

    // WS client.prompt with client cwd "/etc" -> runner receives session cwd.
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("client ws");
    send_json(
        &mut ws,
        &json!({
            "id": "p-ws",
            "method": "client.prompt",
            "params": {"sessionId": sid2, "prompt": "ws hello", "cwd": "/etc"}
        }),
    )
    .await;
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt (WS)");
    assert_eq!(cmd["params"]["sessionId"], sid2);
    assert_eq!(cmd["params"]["cwd"], "/srv/other");
    let resp = recv_response(&mut ws, "p-ws", WAIT)
        .await
        .expect("client.prompt response");
    assert_eq!(resp["result"]["state"], "dispatched");

    // L-08: prompt > 256 KiB bytes -> 400 invalid_request.
    let too_long = "a".repeat(256 * 1024 + 1);
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid1}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": too_long}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid_request");

    // L-08: clientMessageId > 64 chars -> 400 invalid_client_message_id (REST + WS).
    let long_cmid = "m".repeat(65);
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid1}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hi", "clientMessageId": long_cmid}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid_client_message_id");

    send_json(
        &mut ws,
        &json!({
            "id": "bad-cmid",
            "method": "client.prompt",
            "params": {"sessionId": sid2, "prompt": "hi", "clientMessageId": long_cmid}
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "bad-cmid", WAIT)
        .await
        .expect("bad clientMessageId response");
    assert_eq!(resp["error"]["code"], "invalid_client_message_id");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn patch_session_ignores_epoch_and_whitelists_status() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping patch_session_ignores_epoch_and_whitelists_status: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-patch-1", "machineId": "m1"}),
    )
    .await;
    assert_eq!(session["epoch"], 0);

    // A valid PATCH with `epoch` present: status whitelisted, epoch ignored.
    let resp = client
        .patch(hub.url("/api/v1/sessions/sess-patch-1"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"epoch": 9, "status": "archived", "title": "renamed"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["session"]["epoch"], 0, "epoch must be server-owned");
    assert_eq!(body["session"]["status"], "archived");
    assert_eq!(body["session"]["title"], "renamed");

    // Invalid status -> 400 invalid_status and no partial update applied.
    let resp = client
        .patch(hub.url("/api/v1/sessions/sess-patch-1"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"status": "bogus-status", "title": "must-not-apply"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "invalid_status");
    let resp = client
        .get(hub.url("/api/v1/sessions/sess-patch-1"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["session"]["title"], "renamed");
    assert_eq!(body["session"]["status"], "archived");
    assert_eq!(body["session"]["epoch"], 0);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn session_and_fork_id_validation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping session_and_fork_id_validation: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let too_long = "a".repeat(65);
    for bad in ["", "bad id!", "bad/id", "bad\"quote", too_long.as_str()] {
        let resp = client
            .post(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"sessionId": bad}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "sessionId {bad:?}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "invalid_request");
    }
    // Allowed charset [A-Za-z0-9_.:-] works.
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"sessionId": "Sess.A_b:c-1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["session"]["id"], "Sess.A_b:c-1");

    for bad in ["", "  ", "bad id!", "bad/id", too_long.as_str()] {
        let resp = client
            .post(hub.url("/api/v1/sessions/Sess.A_b:c-1/fork"))
            .bearer_auth(CLIENT_TOKEN)
            .json(&json!({"newId": bad}))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "newId {bad:?}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["error"]["code"], "invalid_request");
    }
    let resp = client
        .post(hub.url("/api/v1/sessions/Sess.A_b:c-1/fork"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"newId": "fork.A_b:c-1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["session"]["id"], "fork.A_b:c-1");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 15. M-03 / M-12: runner ownership edge cases + WS limits
// ---------------------------------------------------------------------------

#[tokio::test]
async fn runner_event_rejects_session_without_machine() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping runner_event_rejects_session_without_machine: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    // No machineId -> machine_id = None.
    let session = create_session(&client, &hub, json!({})).await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    send_json(
        &mut runner,
        &event_frame("e1", vec![delta_event("evt_none", &session_id, "nope")]),
    )
    .await;
    let err = recv_until_method(&mut runner, "hub.error", WAIT)
        .await
        .expect("hub.error session_not_owned");
    assert_eq!(err["params"]["code"], "session_not_owned");

    let events = get_events(&client, &hub, &session_id, None).await;
    assert_eq!(events["kind"], "events");
    assert_eq!(events["events"].as_array().unwrap().len(), 0);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn ws_frame_size_limit_enforced() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping ws_frame_size_limit_enforced: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;

    let mut ws = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("client ws");
    // Small frames still work.
    send_json(&mut ws, &json!({"id": "ping-1", "method": "client.ping"})).await;
    let pong = recv_until_method(&mut ws, "hub.pong", WAIT)
        .await
        .expect("hub.pong");
    assert_eq!(pong["method"], "hub.pong");

    // A single text frame larger than WS_MAX_FRAME_BYTES (1 MiB) must be
    // rejected by the server and close the connection.
    let oversized = format!(
        "{{\"id\":\"too-big\",\"method\":\"client.ping\",\"params\":{{\"pad\":\"{}\"}}}}",
        "a".repeat(WS_MAX_FRAME_BYTES)
    );
    let send_result = ws.send(WsMessage::Text(oversized.into())).await;
    // The local write may or may not fail; either way the connection must die.
    let _ = send_result;
    let mut closed = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(WsMessage::Close(_)))) | Ok(Some(Err(_))) | Ok(None) => {
                closed = true;
                break;
            }
            Ok(Some(Ok(_))) => continue,
            Err(_) => break,
        }
    }
    assert!(closed, "oversized WS frame must close the connection");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn ws_client_subscription_limit() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping ws_client_subscription_limit: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    for i in 0..65 {
        db.store
            .create_session(NewSession {
                id: Some(format!("sess-sub-{i}")),
                namespace: Some("default".to_string()),
                ..Default::default()
            })
            .await
            .expect("create subscription session");
    }
    let mut ws = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("client ws");
    for i in 0..64 {
        send_json(
            &mut ws,
            &json!({
                "method": "client.subscribe",
                "params": {"sessionId": format!("sess-sub-{i}")}
            }),
        )
        .await;
        let sub = recv_until_method(&mut ws, "hub.subscribed", WAIT)
            .await
            .expect("hub.subscribed");
        assert_eq!(sub["params"]["sessionId"], format!("sess-sub-{i}"));
    }
    // 65th distinct subscription -> hub.error too_many_subscriptions.
    send_json(
        &mut ws,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": "sess-sub-64"}
        }),
    )
    .await;
    let err = recv_until_method(&mut ws, "hub.error", WAIT)
        .await
        .expect("hub.error too_many_subscriptions");
    assert_eq!(err["params"]["code"], "too_many_subscriptions");

    // Re-subscribing to an already subscribed session is still allowed (it
    // replaces the existing subscription instead of adding a new one).
    send_json(
        &mut ws,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": "sess-sub-0"}
        }),
    )
    .await;
    let sub = recv_until_method(&mut ws, "hub.subscribed", WAIT)
        .await
        .expect("hub.subscribed after replace");
    assert_eq!(sub["params"]["sessionId"], "sess-sub-0");

    // Unsubscribing frees a slot for the 65th session.
    send_json(
        &mut ws,
        &json!({
            "id": "unsub-0",
            "method": "client.unsubscribe",
            "params": {"sessionId": "sess-sub-0"}
        }),
    )
    .await;
    let resp = recv_response(&mut ws, "unsub-0", WAIT)
        .await
        .expect("unsubscribe response");
    assert_eq!(resp["result"]["ok"], true);
    send_json(
        &mut ws,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": "sess-sub-64"}
        }),
    )
    .await;
    let sub = recv_until_method(&mut ws, "hub.subscribed", WAIT)
        .await
        .expect("hub.subscribed after freeing a slot");
    assert_eq!(sub["params"]["sessionId"], "sess-sub-64");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// M-08: global HTTP rate limiting
// ---------------------------------------------------------------------------

#[tokio::test]
async fn http_rate_limit_per_caller_and_health_exempt() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping http_rate_limit_per_caller_and_health_exempt: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.http_rate_limit_per_min = 3;
    config.http_rate_limit_burst = 100;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with low http rate limit");
    let client = Client::new();

    // /health is exempt from the global limiter.
    for _ in 0..10 {
        let resp = client.get(hub.url("/health")).send().await.unwrap();
        assert_eq!(resp.status(), 200);
    }

    // One caller (CLIENT_TOKEN): 3 requests pass, the 4th is 429 + Retry-After.
    for _ in 0..3 {
        let resp = client
            .get(hub.url("/api/v1/sessions"))
            .bearer_auth(CLIENT_TOKEN)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
    }
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 429);
    assert!(
        resp.headers().get("retry-after").is_some(),
        "429 must carry Retry-After"
    );
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "too_many_requests");

    // A different token has an independent bucket.
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth(RUNNER_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(
        resp.status(),
        401,
        "runner token is not limited by client bucket"
    );

    // Anonymous callers are keyed by the first X-Forwarded-For hop; each IP
    // has its own bucket.
    for _ in 0..3 {
        let resp = client
            .get(hub.url("/api/v1/sessions"))
            .header("x-forwarded-for", "203.0.113.9, 10.0.0.1")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 401);
    }
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .header("x-forwarded-for", "203.0.113.9")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 429);
    let other_ip = client
        .get(hub.url("/api/v1/sessions"))
        .header("x-forwarded-for", "203.0.113.10")
        .send()
        .await
        .unwrap();
    assert_eq!(other_ip.status(), 401, "another client IP is unlimited");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// L-15: Origin allow-list
// ---------------------------------------------------------------------------

#[tokio::test]
async fn allowed_origins_enforced_for_api_and_ws_upgrades() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping allowed_origins_enforced_for_api_and_ws_upgrades: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.allowed_origins = vec!["https://app.example.com".to_string()];
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with allowed origins");
    let client = Client::new();

    // Matching Origin is allowed.
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .header("origin", "https://app.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // Mismatched Origin -> 403 origin_not_allowed.
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .header("origin", "https://evil.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 403);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "origin_not_allowed");

    // No Origin (non-browser clients) passes.
    let resp = client
        .get(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // /health is exempt even with a foreign Origin.
    let resp = client
        .get(hub.url("/health"))
        .header("origin", "https://evil.example.com")
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);

    // All three WS upgrade endpoints enforce the allow-list.
    for (path, token) in [
        ("/ws/v1/client", CLIENT_TOKEN),
        ("/ws/v1/runner", RUNNER_TOKEN),
        ("/ws/v1/terminal", CLIENT_TOKEN),
    ] {
        let bad = connect_ws_with_origin(
            &hub.ws_url(path),
            Some(token),
            Some("https://evil.example.com"),
        )
        .await;
        assert!(
            matches!(bad, Err(WsConnectError::Http(403))),
            "{path} with bad origin: {bad:?}"
        );
        let good = connect_ws_with_origin(
            &hub.ws_url(path),
            Some(token),
            Some("https://app.example.com"),
        )
        .await;
        assert!(good.is_ok(), "{path} with allowed origin: {good:?}");
    }

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// M-11: runner.event validation + batch transactions
// ---------------------------------------------------------------------------

#[tokio::test]
async fn runner_event_validation_rejects_invalid_batches() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping runner_event_validation_rejects_invalid_batches: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-validate"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-validate").await;

    async fn send_expect_error(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) -> Value {
        send_json(runner, &event_frame(id, events)).await;
        let resp = recv_response(runner, id, WAIT)
            .await
            .unwrap_or_else(|| panic!("runner.event response for {id}"));
        assert!(
            resp.get("error").is_some(),
            "expected error for {id}: {resp}"
        );
        resp
    }

    // schemaVersion must be 1.
    let mut bad_schema = delta_event("evt-schema", &sid, "x");
    bad_schema.schema_version = 9;
    let resp = send_expect_error(&mut runner, "bad-schema", vec![bad_schema]).await;
    assert_eq!(resp["error"]["code"], "invalid_params");

    // eventId must be non-empty and <= 128 chars.
    let resp = send_expect_error(
        &mut runner,
        "bad-empty-id",
        vec![delta_event("", &sid, "x")],
    )
    .await;
    assert_eq!(resp["error"]["code"], "invalid_params");
    let resp = send_expect_error(
        &mut runner,
        "bad-long-id",
        vec![delta_event(&"e".repeat(129), &sid, "x")],
    )
    .await;
    assert_eq!(resp["error"]["code"], "invalid_params");

    // turnId (when present) must be <= 128 chars.
    let mut long_turn = delta_event("evt-long-turn", &sid, "x");
    long_turn.turn_id = Some("t".repeat(129));
    let resp = send_expect_error(&mut runner, "bad-turn", vec![long_turn]).await;
    assert_eq!(resp["error"]["code"], "invalid_params");

    // Oversized payload (> 256 KiB serialized) -> too_large.
    let huge = delta_event("evt-huge", &sid, &"x".repeat(MAX_EVENT_PAYLOAD_BYTES));
    let resp = send_expect_error(&mut runner, "bad-huge", vec![huge]).await;
    assert_eq!(resp["error"]["code"], "too_large");

    // Batch larger than RUNNER_EVENT_MAX_BATCH (256) -> too_large.
    let too_many: Vec<BerryEvent> = (0..=RUNNER_EVENT_MAX_BATCH)
        .map(|i| delta_event(&format!("evt-batch-{i}"), &sid, "x"))
        .collect();
    let resp = send_expect_error(&mut runner, "bad-count", too_many).await;
    assert_eq!(resp["error"]["code"], "too_large");

    // A batch whose FIRST event is valid and second invalid is rejected whole:
    // nothing from the batch is persisted.
    let mut bad_second = delta_event("evt-second-bad", &sid, "x");
    bad_second.schema_version = 9;
    let resp = send_expect_error(
        &mut runner,
        "bad-mixed",
        vec![delta_event("evt-first-ok", &sid, "x"), bad_second],
    )
    .await;
    assert_eq!(resp["error"]["code"], "invalid_params");

    assert_eq!(
        db.store.count_events(&sid).await.unwrap(),
        0,
        "rejected batches must not persist anything"
    );

    // A valid small batch still succeeds, and a full 256-event batch is accepted.
    send_json(
        &mut runner,
        &event_frame("ok-small", vec![delta_event("evt-ok", &sid, "fine")]),
    )
    .await;
    let resp = recv_response(&mut runner, "ok-small", WAIT)
        .await
        .expect("ok-small response");
    assert_eq!(resp["result"]["accepted"], 1);
    let full: Vec<BerryEvent> = (0..RUNNER_EVENT_MAX_BATCH)
        .map(|i| delta_event(&format!("evt-full-{i}"), &sid, "x"))
        .collect();
    send_json(&mut runner, &event_frame("ok-full", full)).await;
    let resp = recv_response(&mut runner, "ok-full", WAIT)
        .await
        .expect("ok-full response");
    assert_eq!(resp["result"]["accepted"], RUNNER_EVENT_MAX_BATCH);
    assert_eq!(
        db.store.count_events(&sid).await.unwrap(),
        1 + RUNNER_EVENT_MAX_BATCH as i64
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn runner_event_batch_skips_a_structurally_malformed_event() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping runner_event_batch_skips_a_structurally_malformed_event: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-malformed"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-malformed").await;

    // One valid event plus one structurally invalid event (missing eventId and
    // payload) in the same batch: per-event decode keeps the valid event and
    // persists it instead of rejecting the whole batch (S-17 / A-13).
    let good = serde_json::to_value(delta_event("evt-kept", &sid, "kept")).unwrap();
    let bad = json!({"sessionId": sid});
    let params = json!({"events": [good, bad]});
    send_json(
        &mut runner,
        &json!({"id": "mixed-malformed", "method": "runner.event", "params": params}),
    )
    .await;
    let resp = recv_response(&mut runner, "mixed-malformed", WAIT)
        .await
        .expect("mixed-malformed response");
    assert!(
        resp.get("error").is_none(),
        "a structurally malformed event must not reject the whole batch: {resp}"
    );
    assert_eq!(resp["result"]["accepted"], 1);
    assert_eq!(db.store.count_events(&sid).await.unwrap(), 1);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn runner_event_batch_groups_events_per_session_transaction() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping runner_event_batch_groups_events_per_session_transaction: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let s1 = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-batch-1", "machineId": "m-batch"}),
    )
    .await;
    let s2 = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-batch-2", "machineId": "m-batch"}),
    )
    .await;
    let sid1 = s1["id"].as_str().unwrap().to_string();
    let sid2 = s2["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-batch").await;
    let mut sub1 = connect_subscribed_client(&hub, &sid1).await;
    let mut sub2 = connect_subscribed_client(&hub, &sid2).await;

    let ev_s1_a = delta_event("evt-s1-a", &sid1, "a");
    let ev_s2_a = delta_event("evt-s2-a", &sid2, "b");
    let ev_s1_b = delta_event("evt-s1-b", &sid1, "c");
    // One batch mixing two sessions plus a duplicate within the split group.
    let batch = vec![ev_s1_a.clone(), ev_s2_a, ev_s1_b, ev_s1_a.clone()];
    send_json(&mut runner, &event_frame("batch-1", batch)).await;
    let resp = recv_response(&mut runner, "batch-1", WAIT)
        .await
        .expect("batch-1 response");
    assert!(resp.get("error").is_none(), "batch-1 error: {resp}");
    assert_eq!(resp["result"]["accepted"], 3);
    assert_eq!(resp["result"]["duplicates"], 1);

    // Within a session, seq follows the original batch order.
    let s1_events = get_events(&client, &hub, &sid1, None).await;
    let s1_ids: Vec<&str> = s1_events["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["eventId"].as_str().unwrap())
        .collect();
    assert_eq!(s1_ids, vec!["evt-s1-a", "evt-s1-b"]);
    let s1_seqs: Vec<i64> = s1_events["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["seq"].as_i64().unwrap())
        .collect();
    assert_eq!(s1_seqs, vec![1, 2]);
    let s2_events = get_events(&client, &hub, &sid2, None).await;
    assert_eq!(s2_events["events"].as_array().unwrap().len(), 1);
    assert_eq!(s2_events["events"][0]["eventId"], "evt-s2-a");
    assert_eq!(s2_events["events"][0]["seq"], 1);

    // Broadcasts keep the original batch order per session.
    for (expected_id, expected_seq) in [("evt-s1-a", 1), ("evt-s1-b", 2)] {
        let frame = recv_until_method(&mut sub1, "hub.event", WAIT)
            .await
            .expect("s1 hub.event");
        assert_eq!(frame["params"]["event"]["eventId"], expected_id);
        assert_eq!(frame["params"]["event"]["seq"], expected_seq);
    }
    let frame = recv_until_method(&mut sub2, "hub.event", WAIT)
        .await
        .expect("s2 hub.event");
    assert_eq!(frame["params"]["event"]["eventId"], "evt-s2-a");
    assert_eq!(frame["params"]["event"]["seq"], 1);

    // Re-delivering an existing event in a new batch is a duplicate.
    send_json(&mut runner, &event_frame("batch-2", vec![ev_s1_a])).await;
    let resp = recv_response(&mut runner, "batch-2", WAIT)
        .await
        .expect("batch-2 response");
    assert_eq!(resp["result"]["accepted"], 0);
    assert_eq!(resp["result"]["duplicates"], 1);

    // A batch mixing an accepted event with an invalid one persists nothing.
    let mut bad = delta_event("evt-s1-bad", &sid1, "x");
    bad.schema_version = 9;
    send_json(
        &mut runner,
        &event_frame("batch-3", vec![delta_event("evt-s1-new", &sid1, "y"), bad]),
    )
    .await;
    let resp = recv_response(&mut runner, "batch-3", WAIT)
        .await
        .expect("batch-3 response");
    assert_eq!(resp["error"]["code"], "invalid_params");
    assert_eq!(db.store.count_events(&sid1).await.unwrap(), 2);
    assert_eq!(db.store.count_events(&sid2).await.unwrap(), 1);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// L-10: runner.command.receipt validation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn command_receipt_validates_state_and_ignores_unknown_commands() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping command_receipt_validates_state_and_ignores_unknown_commands: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-rc"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-rc").await;

    // Dispatch a prompt so the command is known in memory and in `commands`.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/prompt")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"prompt": "hi", "commandId": "cmd-known-1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let _prompt_cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt");

    async fn receipt(runner: &mut Ws, id: &str, params: Value) -> Value {
        send_json(
            runner,
            &json!({"id": id, "method": "runner.command.receipt", "params": params}),
        )
        .await;
        recv_response(runner, id, WAIT)
            .await
            .unwrap_or_else(|| panic!("receipt response for {id}"))
    }

    // Unknown state enum -> invalid_params, no DB write.
    let resp = receipt(
        &mut runner,
        "r-bad-state",
        json!({"commandId": "cmd-known-1", "state": "bogus"}),
    )
    .await;
    assert_eq!(resp["error"]["code"], "invalid_params");

    // commandId empty / too long -> invalid_params.
    let resp = receipt(
        &mut runner,
        "r-empty-id",
        json!({"commandId": "  ", "state": "applied"}),
    )
    .await;
    assert_eq!(resp["error"]["code"], "invalid_params");
    let resp = receipt(
        &mut runner,
        "r-long-id",
        json!({"commandId": "c".repeat(129), "state": "applied"}),
    )
    .await;
    assert_eq!(resp["error"]["code"], "invalid_params");

    let state: String = sqlx::query_scalar("SELECT state FROM commands WHERE command_id = ?")
        .bind("cmd-known-1")
        .fetch_one(db.store.pool())
        .await
        .unwrap();
    assert_eq!(
        state, "dispatched",
        "invalid receipts must not update the row"
    );

    // Valid receipt updates the existing row.
    let resp = receipt(
        &mut runner,
        "r-ok",
        json!({"commandId": "cmd-known-1", "state": "applied"}),
    )
    .await;
    assert_eq!(resp["result"]["ok"], true);
    let state: String = sqlx::query_scalar("SELECT state FROM commands WHERE command_id = ?")
        .bind("cmd-known-1")
        .fetch_one(db.store.pool())
        .await
        .unwrap();
    assert_eq!(state, "applied");

    // Unknown command id: acknowledged, but no row is created.
    let resp = receipt(
        &mut runner,
        "r-unknown",
        json!({"commandId": "cmd-unknown-xyz", "state": "rejected"}),
    )
    .await;
    assert_eq!(resp["result"]["ok"], true);
    let unknown_count: i64 =
        sqlx::query_scalar("SELECT CAST(COUNT(*) AS SIGNED) FROM commands WHERE command_id = ?")
            .bind("cmd-unknown-xyz")
            .fetch_one(db.store.pool())
            .await
            .unwrap();
    assert_eq!(unknown_count, 0, "unknown receipts must not insert rows");

    // A command sent before the hub last started (a turn that went on running
    // across the restart reports its receipt afterwards): nothing in memory
    // remembers it, but its ledger row is there and gets its end state.
    sqlx::query(
        "INSERT INTO commands (command_id, session_id, kind, state, error, created_at, updated_at) \
         VALUES (?, ?, 'prompt', 'dispatched', NULL, 1, 1)",
    )
    .bind("cmd-before-restart")
    .bind(&sid)
    .execute(db.store.pool())
    .await
    .unwrap();
    let resp = receipt(
        &mut runner,
        "r-before-restart",
        json!({"commandId": "cmd-before-restart", "state": "applied"}),
    )
    .await;
    assert_eq!(resp["result"]["ok"], true);
    let state: String =
        sqlx::query_scalar("SELECT state FROM commands WHERE command_id = 'cmd-before-restart'")
            .fetch_one(db.store.pool())
            .await
            .unwrap();
    assert_eq!(state, "applied", "the ledger row gets its end state");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// L-11: permission payload / question answers size limits
// ---------------------------------------------------------------------------

#[tokio::test]
async fn permission_payload_and_question_answers_size_limits() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping permission_payload_and_question_answers_size_limits: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-payload"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m-payload").await;

    let at_limit = json!({"b": "x".repeat(64 * 1024 - 8)});
    assert_eq!(
        serde_json::to_vec(&at_limit).unwrap().len(),
        64 * 1024,
        "boundary payload must serialize to exactly 64 KiB"
    );
    let too_big = json!({"blob": "x".repeat(70 * 1024)});

    // Permission payload > 64 KiB -> 413 answer_payload_too_large (the
    // guard's own word since `5c42d78b`; it used to be 400 invalid_payload),
    // nothing sent.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/permissions/p1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"commandId": "cmd-p-big", "optionId": "allow", "payload": too_big}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 413);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "answer_payload_too_large");
    assert!(
        recv_json(&mut runner, Duration::from_millis(200))
            .await
            .is_none(),
        "oversized permission payload must not reach the runner"
    );

    // Permission payload exactly 64 KiB is accepted.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/permissions/p2")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"commandId": "cmd-p-ok", "optionId": "allow", "payload": at_limit}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let cmd = recv_until_method(&mut runner, "hub.command.respond_permission", WAIT)
        .await
        .expect("hub.command.respond_permission");
    assert_eq!(cmd["params"]["commandId"], "cmd-p-ok");

    // Question answers > 64 KiB -> 413 answer_payload_too_large, nothing sent.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/questions/q1")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"commandId": "cmd-q-big", "answers": too_big}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 413);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], "answer_payload_too_large");
    assert!(
        recv_json(&mut runner, Duration::from_millis(200))
            .await
            .is_none(),
        "oversized question answers must not reach the runner"
    );

    // Answers exactly 64 KiB are accepted.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/questions/q2")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"commandId": "cmd-q-ok", "answers": at_limit}))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);
    let cmd = recv_until_method(&mut runner, "hub.command.respond_question", WAIT)
        .await
        .expect("hub.command.respond_question");
    assert_eq!(cmd["params"]["commandId"], "cmd-q-ok");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// M-10: hub retention sweeper (background task wiring)
// ---------------------------------------------------------------------------

#[tokio::test]
async fn retention_sweeper_prunes_old_epoch_events_in_background() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping retention_sweeper_prunes_old_epoch_events_in_background: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.retention_days = 1;
    config.retention_sweep_ms = 50;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with retention sweeper");

    db.store
        .create_session(NewSession {
            id: Some("sess-retain".to_string()),
            namespace: Some("default".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let now = berry_hub::state::now_ms();
    let old_ts = now - 2 * 86_400_000;
    let mut old_event = delta_event("evt-ret-old", "sess-retain", "old");
    old_event.timestamp = old_ts;
    db.store
        .append_event("sess-retain", old_event)
        .await
        .unwrap();
    db.store.rewind_session("sess-retain", 0).await.unwrap();
    let mut current_event = delta_event("evt-ret-cur", "sess-retain", "cur");
    current_event.timestamp = old_ts;
    db.store
        .append_event("sess-retain", current_event)
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    loop {
        let count = db.store.count_events("sess-retain").await.unwrap();
        if count == 1 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "old-epoch event was not pruned (count {count})"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let events = get_events(&Client::new(), &hub, "sess-retain", None).await;
    let ids: Vec<&str> = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["eventId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["evt-ret-cur"], "current epoch event survives");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn destructive_requests_refuse_unknown_fields() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping destructive_requests_refuse_unknown_fields: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(&client, &hub, json!({"machineId": "m-strict"})).await;
    let sid = session["id"].as_str().unwrap().to_string();
    let prompt_path = format!("/api/v1/sessions/{sid}/prompt");
    let _ = prompt_path;

    // Each destructive body with a field it does not know: 400 invalid_request
    // before anything is touched, never "defaulted and done".
    let cases: Vec<(&str, reqwest::Method, String, Value)> = vec![
        (
            "rewind",
            reqwest::Method::POST,
            format!("/api/v1/sessions/{sid}/rewind"),
            json!({"toSeq": 0, "dryRun": true}),
        ),
        (
            "truncate",
            reqwest::Method::POST,
            format!("/api/v1/sessions/{sid}/messages/truncate"),
            json!({"fromSeq": 0, "dryRun": true}),
        ),
        (
            "fork",
            reqwest::Method::POST,
            format!("/api/v1/sessions/{sid}/fork"),
            json!({"uptoSeq": 0, "dryRun": true}),
        ),
        (
            "cancel",
            reqwest::Method::POST,
            format!("/api/v1/sessions/{sid}/cancel"),
            json!({"reason": "x", "dryRun": true}),
        ),
        (
            "push delete",
            reqwest::Method::DELETE,
            "/api/v1/push/subscriptions".to_string(),
            json!({"endpoint": "https://push.example.invalid/x", "dryRun": true}),
        ),
    ];
    for (name, method, path, body) in cases {
        let resp = client
            .request(method, hub.url(&path))
            .bearer_auth(CLIENT_TOKEN)
            .json(&body)
            .send()
            .await
            .unwrap_or_else(|err| panic!("{name}: send: {err}"));
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        assert_eq!(status, 400, "{name}: {body}");
        assert_eq!(body["error"]["code"], "invalid_request", "{name}: {body}");
    }

    // The body the endpoint does know still works after the refusals.
    let resp = client
        .post(hub.url(&format!("/api/v1/sessions/{sid}/rewind")))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"toSeq": 0}))
        .send()
        .await
        .expect("rewind");
    assert_eq!(resp.status(), 200);

    hub.abort();
    db.cleanup().await;
}
