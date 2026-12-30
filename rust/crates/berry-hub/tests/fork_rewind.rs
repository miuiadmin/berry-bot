//! Integration tests for the M3 B5 fork / rewind REST endpoints.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use berry_store::NewMessage;
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(3);
const T: i64 = 1_700_000_000_000;

fn delta_event(event_id: &str, session_id: &str, delta: &str, at: i64) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: delta.to_string(),
            revision: None,
        },
    );
    ev.timestamp = at;
    ev
}

fn turn_ended_event(event_id: &str, session_id: &str, turn_id: &str, at: i64) -> BerryEvent {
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
    ev.timestamp = at;
    ev
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn send_runner_events(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) -> Value {
    send_json(runner, &event_frame(id, events)).await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
    resp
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

async fn patch_json(
    client: &Client,
    hub: &Hub,
    path: &str,
    body: Value,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.patch(hub.url(path)).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let resp = req.send().await.expect("PATCH request");
    let status = resp.status().as_u16();
    let value: Value = resp.json().await.expect("PATCH JSON response");
    (status, value)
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
        .expect("accessToken")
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

async fn create_session(client: &Client, hub: &Hub, bearer: &str, body: Value) -> Value {
    let (status, body) = post_json(client, hub, "/api/v1/sessions", body, Some(bearer)).await;
    assert!(
        status == 200 || status == 201,
        "create session failed: {status} {body}"
    );
    body["session"].clone()
}

#[allow(clippy::too_many_arguments)]
async fn add_message(
    store: &berry_store::Store,
    id: &str,
    session_id: &str,
    seq: i64,
    local_id: &str,
    role: &str,
    text: &str,
    created_at: i64,
) {
    store
        .insert_message(NewMessage {
            id: id.to_string(),
            session_id: session_id.to_string(),
            seq,
            local_id: Some(local_id.to_string()),
            role: Some(role.to_string()),
            content: json!({"type": "text", "text": text}),
            created_at,
        })
        .await
        .expect("insert message");
}

fn event_ids(body: &Value) -> Vec<&str> {
    body["events"]
        .as_array()
        .expect("events array")
        .iter()
        .map(|ev| ev["eventId"].as_str().expect("eventId"))
        .collect()
}

// ---------------------------------------------------------------------------
// 1. Fork REST: copy + isolation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn fork_rest_creates_independent_session() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping fork_rest_creates_independent_session: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let session = create_session(
        &client,
        &hub,
        CLIENT_TOKEN,
        json!({
            "sessionId": "sess-src",
            "machineId": "m1",
            "tag": "src-tag",
            "agent": "claude",
            "model": "glm-5.4",
            "cwd": "/work",
            "metadata": {"k": "v"}
        }),
    )
    .await;
    assert_eq!(session["id"], "sess-src");
    let (status, body) = patch_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-src",
        json!({"title": "源会话标题"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "patch title: {body}");

    let mut runner = connect_runner(&hub, "m1").await;
    let resp = send_runner_events(
        &mut runner,
        "e-src",
        vec![
            delta_event("evt-1", "sess-src", "one", T + 1000),
            delta_event("evt-2", "sess-src", "two", T + 2000),
            delta_event("evt-3", "sess-src", "three", T + 3000),
        ],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 3);

    // Messages: m1 and m2 fall at or before the full-fork cutoff (T+3000),
    // m3 falls after it.
    add_message(
        &db.store,
        "m1",
        "sess-src",
        11,
        "l1",
        "user",
        "今天下午去北京路吃火锅",
        T + 1000,
    )
    .await;
    add_message(
        &db.store,
        "m2",
        "sess-src",
        12,
        "l2",
        "assistant",
        "fork 历史 hello",
        T + 2500,
    )
    .await;
    add_message(
        &db.store,
        "m3",
        "sess-src",
        13,
        "l3",
        "user",
        "after cutoff 不应复制",
        T + 5000,
    )
    .await;

    // Full fork with an explicit id and tag override.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-src/fork",
        json!({"newId": "sess-fork", "tag": "fork-tag"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork: {body}");
    let fork = &body["session"];
    assert_eq!(fork["id"], "sess-fork");
    assert_eq!(fork["namespace"], "default");
    assert_eq!(fork["machineId"], "m1");
    assert_eq!(fork["tag"], "fork-tag");
    assert_eq!(fork["agent"], "claude");
    assert_eq!(fork["model"], "glm-5.4");
    assert_eq!(fork["cwd"], "/work");
    assert_eq!(fork["title"], "源会话标题");
    assert_eq!(fork["status"], "active");
    assert_eq!(fork["epoch"], 0);
    // W5-6: PATCH title appends a canonical `session.title.changed` event (seq 1),
    // followed by evt-1..evt-3 at seq 2..4.
    assert_eq!(fork["lastSeq"], 4);
    assert_eq!(fork["lastEventAt"], T + 3000);
    assert_eq!(fork["metadata"]["k"], "v");
    assert_eq!(fork["metadata"]["forkedFrom"], "sess-src");
    assert_eq!(fork["metadata"]["forkedAtSeq"], 4);

    // Forked events: same ids/seqs under epoch 0, origin replay.
    let (status, events) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork events: {events}");
    assert_eq!(events["kind"], "events");
    let forked_events = events["events"].as_array().unwrap();
    assert_eq!(forked_events.len(), 4);
    assert_eq!(forked_events[0]["payload"]["type"], "session.title.changed");
    assert_eq!(&event_ids(&events)[1..], &["evt-1", "evt-2", "evt-3"]);
    for (index, ev) in events["events"].as_array().unwrap().iter().enumerate() {
        assert_eq!(ev["seq"], (index + 1) as i64);
        assert_eq!(ev["epoch"], 0);
        assert_eq!(ev["origin"], "replay");
        assert_eq!(ev["sessionId"], "sess-fork");
        assert!(ev["ingestedAt"].is_i64());
    }

    // Forked messages get fresh ids while preserving content/state.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork messages: {body}");
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2, "messages: {body}");
    assert_eq!(messages[0]["seq"], 11);
    assert_eq!(messages[0]["content"]["text"], "今天下午去北京路吃火锅");
    assert!(messages[0]["id"].as_str().unwrap() != "m1");
    assert!(messages[0]["id"].as_str().unwrap().starts_with("m1"));
    assert_eq!(messages[1]["seq"], 12);
    assert_eq!(messages[1]["content"]["text"], "fork 历史 hello");
    assert!(messages[1]["id"].as_str().unwrap() != "m2");
    let fork_message_id = messages[0]["id"].as_str().unwrap().to_string();

    // Full-text search works on the fork's own projection.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork/messages/search?q=北京路",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork search: {body}");
    let hits = body["messages"].as_array().unwrap();
    assert_eq!(hits.len(), 1, "search hits: {body}");
    assert_eq!(hits[0]["sessionId"], "sess-fork");
    assert_eq!(hits[0]["messageId"], fork_message_id);
    assert!(hits[0]["snippet"].as_str().unwrap().contains("北京路"));
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork/messages/search?q=不应复制",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(body["messages"].as_array().unwrap().is_empty());

    // Truncated fork at seq 3 (title event + evt-1 + evt-2, cutoff T+2000 -> only m1).
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-src/fork",
        json!({"newId": "sess-fork-2", "uptoSeq": 3}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork upto 3: {body}");
    assert_eq!(body["session"]["lastSeq"], 3);
    assert_eq!(body["session"]["lastEventAt"], T + 2000);
    assert_eq!(body["session"]["tag"], "src-tag");
    assert_eq!(body["session"]["metadata"]["forkedAtSeq"], 3);
    let (_, events) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork-2/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(events["events"].as_array().unwrap().len(), 3);
    assert_eq!(
        events["events"][0]["payload"]["type"],
        "session.title.changed"
    );
    assert_eq!(&event_ids(&events)[1..], &["evt-1", "evt-2"]);
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork-2/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["content"]["text"], "今天下午去北京路吃火锅");

    // Fork at seq 0: empty events and messages, ready for fresh appends.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-src/fork",
        json!({"newId": "sess-fork-0", "uptoSeq": 0}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork upto 0: {body}");
    assert_eq!(body["session"]["lastSeq"], 0);
    assert!(body["session"]["lastEventAt"].is_null());
    assert_eq!(body["session"]["metadata"]["forkedAtSeq"], 0);
    let (_, events) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork-0/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(events["events"].as_array().unwrap().is_empty());
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork-0/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert!(body["messages"].as_array().unwrap().is_empty());

    // Generated id + retained source tag when newId/tag omitted.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-src/fork",
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork auto id: {body}");
    let auto_id = body["session"]["id"].as_str().unwrap();
    assert!(auto_id.starts_with("sess_"), "auto id: {auto_id}");
    assert_eq!(body["session"]["tag"], "src-tag");
    assert_eq!(body["session"]["lastSeq"], 4);

    // Appending through the runner to the fork starts at seq 5 and does not
    // touch the source.
    let resp = send_runner_events(
        &mut runner,
        "e-fork",
        vec![delta_event("fork-evt-1", "sess-fork", "new", T + 9000)],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 1);
    let (_, fork_events) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-fork/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(
        &event_ids(&fork_events)[1..],
        &["evt-1", "evt-2", "evt-3", "fork-evt-1"]
    );
    let appended = &fork_events["events"][4];
    assert_eq!(appended["seq"], 5);
    assert_eq!(appended["epoch"], 0);
    assert_eq!(appended["sessionId"], "sess-fork");
    let (_, source_events) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-src/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(
        &event_ids(&source_events)[1..],
        &["evt-1", "evt-2", "evt-3"]
    );
    let (_, source_messages) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-src/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(source_messages["messages"].as_array().unwrap().len(), 3);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Fork / rewind validation + auth errors
// ---------------------------------------------------------------------------

#[tokio::test]
async fn fork_rewind_validation_and_auth() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping fork_rewind_validation_and_auth: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(&client, &hub, CLIENT_TOKEN, json!({"sessionId": "sess-v"})).await;
    for i in 1..=2 {
        db.store
            .append_event(
                "sess-v",
                delta_event(&format!("evt-{i}"), "sess-v", "x", T + i * 1000),
            )
            .await
            .unwrap();
    }

    // Auth required for both endpoints.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-v/fork",
        json!({}),
        None,
    )
    .await;
    assert_eq!(status, 401, "fork without token: {body}");
    assert_eq!(body["error"]["code"], "unauthorized");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-v/rewind",
        json!({"toSeq": 0}),
        Some("wrong-token"),
    )
    .await;
    assert_eq!(status, 401, "rewind with bad token: {body}");
    assert_eq!(body["error"]["code"], "unauthorized");

    // Unknown source / unknown rewind target -> 404.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/nope/fork",
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "fork missing: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/nope/rewind",
        json!({"toSeq": 0}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "rewind missing: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    // uptoSeq out of range -> 400 invalid_request.
    for bad in [3, -1] {
        let (status, body) = post_json(
            &client,
            &hub,
            "/api/v1/sessions/sess-v/fork",
            json!({"uptoSeq": bad}),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 400, "fork bad upto {bad}: {body}");
        assert_eq!(body["error"]["code"], "invalid_request");
    }

    // New id conflict -> 409.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-v/fork",
        json!({"newId": "sess-v"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "fork onto source id: {body}");
    assert_eq!(body["error"]["code"], "conflict");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-v/fork",
        json!({"newId": "fork-once"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "first fork: {body}");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-v/fork",
        json!({"newId": "fork-once"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "duplicate fork id: {body}");
    assert_eq!(body["error"]["code"], "conflict");

    // Rewind validation: out of range / missing body field -> 400; epoch
    // stays unchanged.
    for bad in [3, -1] {
        let (status, body) = post_json(
            &client,
            &hub,
            "/api/v1/sessions/sess-v/rewind",
            json!({"toSeq": bad}),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 400, "rewind bad toSeq {bad}: {body}");
        assert_eq!(body["error"]["code"], "invalid_request");
    }
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-v/rewind",
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "rewind missing toSeq: {body}");
    assert_eq!(body["error"]["code"], "invalid_request");
    let (_, session) = get_json(&client, &hub, "/api/v1/sessions/sess-v", Some(CLIENT_TOKEN)).await;
    assert_eq!(session["session"]["epoch"], 0);
    assert_eq!(session["session"]["lastSeq"], 2);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Namespace isolation for fork / rewind
// ---------------------------------------------------------------------------

#[tokio::test]
async fn fork_and_rewind_namespace_isolation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping fork_and_rewind_namespace_isolation: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Alice (ns-a) and Bob (ns-b) are both registered with the admin token
    // (anonymous bootstrap is pinned to the default namespace).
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

    let _runner_a = connect_runner_in_namespace(&hub, "m-a", "ns-a").await;
    let _runner_b = connect_runner_in_namespace(&hub, "m-b", "ns-b").await;

    let sess_a = create_session(
        &client,
        &hub,
        &token_a,
        json!({"sessionId": "sess-a", "machineId": "m-a", "tag": "a"}),
    )
    .await;
    assert_eq!(sess_a["namespace"], "ns-a");
    let sess_b = create_session(
        &client,
        &hub,
        &token_b,
        json!({"sessionId": "sess-b", "machineId": "m-b", "tag": "b"}),
    )
    .await;
    assert_eq!(sess_b["namespace"], "ns-b");

    // Alice forks her own session: succeeds in ns-a, and only Alice sees it.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-a/fork",
        json!({"newId": "fork-a"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "Alice fork: {body}");
    assert_eq!(body["session"]["namespace"], "ns-a");
    assert_eq!(body["session"]["machineId"], "m-a");
    assert_eq!(body["session"]["metadata"]["forkedFrom"], "sess-a");

    let (status, body) = get_json(&client, &hub, "/api/v1/sessions/fork-a", Some(&token_a)).await;
    assert_eq!(status, 200, "Alice reads own fork: {body}");
    assert_eq!(body["session"]["id"], "fork-a");

    // Bob cannot fork, read, or rewind Alice's sessions or fork.
    for (method, path, payload) in [
        (
            "POST",
            "/api/v1/sessions/sess-a/fork",
            Some(json!({"newId": "fork-b-stolen"})),
        ),
        ("POST", "/api/v1/sessions/fork-a/fork", Some(json!({}))),
        (
            "POST",
            "/api/v1/sessions/sess-a/rewind",
            Some(json!({"toSeq": 0})),
        ),
        (
            "POST",
            "/api/v1/sessions/fork-a/rewind",
            Some(json!({"toSeq": 0})),
        ),
    ] {
        let (status, body) = match method {
            "POST" => post_json(&client, &hub, path, payload.unwrap(), Some(&token_b)).await,
            _ => unreachable!(),
        };
        assert_eq!(status, 404, "Bob {path}: {body}");
        assert_eq!(body["error"]["code"], "session_not_found");
    }
    let (status, body) = get_json(&client, &hub, "/api/v1/sessions/fork-a", Some(&token_b)).await;
    assert_eq!(status, 404, "Bob reads Alice's fork: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    // Bob forks his own session in ns-b; Alice cannot see it.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-b/fork",
        json!({"newId": "fork-b"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 200, "Bob fork: {body}");
    assert_eq!(body["session"]["namespace"], "ns-b");
    let (status, _) = get_json(&client, &hub, "/api/v1/sessions/fork-b", Some(&token_a)).await;
    assert_eq!(status, 404, "Alice reads Bob's fork");

    // Admin may fork across namespaces; the fork keeps the source namespace.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-a/fork",
        json!({"newId": "fork-admin"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin fork: {body}");
    assert_eq!(body["session"]["namespace"], "ns-a");

    // Alice can rewind her own session.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-a/rewind",
        json!({"toSeq": 0}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "Alice rewind: {body}");
    assert_eq!(body["session"]["epoch"], 1);
    assert_eq!(body["session"]["lastSeq"], 0);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. Rewind: epoch bump, hub.snapshot-required, new epoch appends
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rewind_advances_epoch_notifies_and_resets_cursor() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping rewind_advances_epoch_notifies_and_resets_cursor: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(
        &client,
        &hub,
        CLIENT_TOKEN,
        json!({"sessionId": "sess-rw", "machineId": "m1", "tag": "rw"}),
    )
    .await;
    let mut runner = connect_runner(&hub, "m1").await;
    let mut client_ws = connect_subscribed_client(&hub, "sess-rw").await;

    // Two events before rewind.
    let resp = send_runner_events(
        &mut runner,
        "e-rw-1",
        vec![
            delta_event("evt-1", "sess-rw", "one", T + 1000),
            delta_event("evt-2", "sess-rw", "two", T + 2000),
        ],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 2);
    // Drain the two live broadcasts so the next frame is the snapshot notice.
    for _ in 0..2 {
        let frame = recv_until_method(&mut client_ws, "hub.event", WAIT)
            .await
            .expect("hub.event");
        assert_eq!(frame["params"]["sessionId"], "sess-rw");
    }

    // Rewind to the tail: epoch -> 1, and the kept events are replayed into
    // it, so lastSeq stays 2.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/rewind",
        json!({"toSeq": 2}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "rewind: {body}");
    assert_eq!(body["session"]["id"], "sess-rw");
    assert_eq!(body["session"]["epoch"], 1);
    assert_eq!(body["session"]["lastSeq"], 2);
    assert_eq!(body["session"]["tag"], "rw");

    // The subscribed WS client is told to re-snapshot.
    let snapshot = recv_until_method(&mut client_ws, "hub.snapshot-required", WAIT)
        .await
        .expect("hub.snapshot-required");
    assert_eq!(snapshot["params"]["sessionId"], "sess-rw");
    assert_eq!(snapshot["params"]["reason"], "epoch_changed");

    // REST cursor from the old epoch -> snapshot_required.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/events?after=0:2",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "old cursor: {body}");
    assert_eq!(body["kind"], "snapshot_required");
    assert_eq!(body["reason"], "epoch_changed");

    // The new epoch holds the two events again, as history.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "kept epoch: {body}");
    assert_eq!(body["kind"], "events");
    let kept: Vec<String> = body["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|event| event["eventId"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(kept, ["evt-1:r1", "evt-2:r1"]);
    assert_eq!(body["events"][0]["origin"], "replay");
    let (status, snapshot_body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/snapshot",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "snapshot: {snapshot_body}");
    assert_eq!(snapshot_body["session"]["epoch"], 1);
    assert_eq!(snapshot_body["cursor"]["epoch"], 1);
    assert_eq!(snapshot_body["cursor"]["seq"], 2);

    // A runner event after rewinding lands in epoch 1 after the kept ones.
    let resp = send_runner_events(
        &mut runner,
        "e-rw-2",
        vec![delta_event("evt-new", "sess-rw", "fresh", T + 5000)],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 1);
    let live = recv_until_method(&mut client_ws, "hub.event", WAIT)
        .await
        .expect("new epoch hub.event");
    assert_eq!(live["params"]["event"]["eventId"], "evt-new");
    assert_eq!(live["params"]["event"]["epoch"], 1);
    assert_eq!(live["params"]["event"]["seq"], 3);

    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(event_ids(&body), vec!["evt-1:r1", "evt-2:r1", "evt-new"]);
    assert_eq!(body["events"][2]["epoch"], 1);
    assert_eq!(body["events"][2]["seq"], 3);
    // A cursor at the start of the new epoch reads all it holds, the kept
    // ones first.
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/events?after=1:0",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(body["kind"], "events");
    assert_eq!(event_ids(&body), vec!["evt-1:r1", "evt-2:r1", "evt-new"]);
    assert_eq!(body["nextCursor"]["epoch"], 1);
    assert_eq!(body["nextCursor"]["seq"], 3);
    // Old epoch cursor is still stale.
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/events?after=0:2",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(body["kind"], "snapshot_required");
    assert_eq!(body["reason"], "epoch_changed");

    // Second rewind -> epoch 2 keeps the first event; the epoch-1 cursor
    // becomes stale too.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/rewind",
        json!({"toSeq": 1}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "second rewind: {body}");
    assert_eq!(body["session"]["epoch"], 2);
    assert_eq!(body["session"]["lastSeq"], 1);
    let snapshot = recv_until_method(&mut client_ws, "hub.snapshot-required", WAIT)
        .await
        .expect("second hub.snapshot-required");
    assert_eq!(snapshot["params"]["reason"], "epoch_changed");
    let (_, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw/events?after=1:1",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(body["kind"], "snapshot_required");
    assert_eq!(body["reason"], "epoch_changed");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 5. Rewind while a turn is active -> 409 turn_active
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rewind_rejects_active_turn() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping rewind_rejects_active_turn: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(
        &client,
        &hub,
        CLIENT_TOKEN,
        json!({"sessionId": "sess-busy", "machineId": "m1"}),
    )
    .await;
    let mut runner = connect_runner(&hub, "m1").await;

    // Dispatch a prompt: an active-turn placeholder is installed in memory.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-busy/prompt",
        json!({"prompt": "running now", "clientMessageId": "cm-1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 202, "prompt dispatch: {body}");
    assert_eq!(body["state"], "dispatched");
    let cmd = recv_until_method(&mut runner, "hub.command.prompt", WAIT)
        .await
        .expect("the prompt reaches the runner");
    let turn_id = cmd["params"]["turnId"]
        .as_str()
        .expect("the hub assigned the prompt its turn id")
        .to_string();

    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-busy/rewind",
        json!({"toSeq": 0}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "rewind with active turn: {body}");
    assert_eq!(body["error"]["code"], "turn_active");
    let (_, session) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-busy",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(session["session"]["epoch"], 0);

    // Once the turn ends the active tracking clears and rewind succeeds.
    let resp = send_runner_events(
        &mut runner,
        "e-busy-end",
        vec![turn_ended_event("evt-end", "sess-busy", &turn_id, T + 1000)],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 1);
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-busy/rewind",
        json!({"toSeq": 1}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "rewind after turn end: {body}");
    assert_eq!(body["session"]["epoch"], 1);
    // Taken back to the first event: it is kept, so lastSeq is 1.
    assert_eq!(body["session"]["lastSeq"], 1);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 6. SSE subscriber receives snapshot-required on rewind and stream ends
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct SseFrame {
    event: Option<String>,
    data: Option<String>,
}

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

    async fn closed_within(&mut self, timeout: Duration) -> bool {
        self.buf.is_empty()
            && matches!(
                tokio::time::timeout(timeout, self.resp.chunk()).await,
                Ok(Ok(None))
            )
    }
}

#[tokio::test]
async fn rewind_notifies_sse_subscriber() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping rewind_notifies_sse_subscriber: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(
        &client,
        &hub,
        CLIENT_TOKEN,
        json!({"sessionId": "sess-sse", "machineId": "m1"}),
    )
    .await;
    let mut runner = connect_runner(&hub, "m1").await;

    // Open the SSE stream (empty session -> replay ends immediately and the
    // subscription is registered).
    let resp = client
        .get(hub.url("/api/v1/sessions/sess-sse/events/stream"))
        .bearer_auth(CLIENT_TOKEN)
        .send()
        .await
        .expect("SSE connect");
    assert_eq!(resp.status(), 200, "SSE status");
    let mut sse = SseReader::new(resp);
    tokio::time::sleep(Duration::from_millis(100)).await;

    // A live event confirms the SSE subscriber is registered.
    let resp = send_runner_events(
        &mut runner,
        "e-sse-1",
        vec![delta_event("evt-sse", "sess-sse", "live", T + 1000)],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 1);
    let frame = sse
        .next_frame(WAIT)
        .await
        .expect("live SSE berry-event frame");
    assert_eq!(frame.event.as_deref(), Some("berry-event"));

    // Rewind -> the SSE stream gets `event: snapshot-required` and ends.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-sse/rewind",
        json!({"toSeq": 1}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "rewind: {body}");
    assert_eq!(body["session"]["epoch"], 1);

    let frame = sse
        .next_frame(WAIT)
        .await
        .expect("SSE snapshot-required frame");
    assert_eq!(frame.event.as_deref(), Some("snapshot-required"));
    let payload: Value =
        serde_json::from_str(frame.data.as_deref().expect("SSE data")).expect("SSE JSON");
    assert_eq!(payload["sessionId"], "sess-sse");
    assert_eq!(payload["reason"], "epoch_changed");
    assert!(
        sse.closed_within(Duration::from_secs(2)).await,
        "SSE stream should end after snapshot-required"
    );

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn fork_rejects_sources_over_event_limit() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping fork_rejects_sources_over_event_limit: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.fork_max_events = 2;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with fork limit");
    let client = Client::new();
    let session = create_session(
        &client,
        &hub,
        CLIENT_TOKEN,
        json!({"sessionId": "sess-fork-lim", "machineId": "m-forklim"}),
    )
    .await;
    let sid = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner_in_namespace(&hub, "m-forklim", "default").await;

    let resp = send_runner_events(
        &mut runner,
        "e1",
        vec![
            delta_event("evt-1", &sid, "a", 1),
            delta_event("evt-2", &sid, "b", 2),
            delta_event("evt-3", &sid, "c", 3),
        ],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 3);

    // 3 events > limit 2 -> 400 fork_too_large, nothing copied.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/fork"),
        json!({}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "oversized fork: {body}");
    assert_eq!(body["error"]["code"], "fork_too_large");
    let (status, listed) = get_json(&client, &hub, "/api/v1/sessions", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200);
    assert_eq!(
        listed["sessions"].as_array().unwrap().len(),
        1,
        "rejected fork must not create a session: {listed}"
    );

    // A boundary copying <= 2 events is allowed.
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{sid}/fork"),
        json!({"uptoSeq": 2}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "fork within limit: {body}");
    assert_eq!(body["session"]["lastSeq"], 2);
    assert_eq!(body["session"]["metadata"]["forkedFrom"], sid);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 9. Raw toSeq rewind cuts projected messages, forgets the native session and
//    seeds the kept conversation for the next prompt.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_raw_toseq_rewind_cuts_messages_and_resets_the_native_session() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping a_raw_toseq_rewind_cuts_messages_and_resets_the_native_session: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    create_session(
        &client,
        &hub,
        CLIENT_TOKEN,
        json!({
            "sessionId": "sess-rw-cut",
            "machineId": "m1",
            "agent": "dsh",
            "metadata": {"dshSessionId": "native-old", "kept": "as it was"}
        }),
    )
    .await;
    let mut runner = connect_runner(&hub, "m1").await;
    let resp = send_runner_events(
        &mut runner,
        "e-rw-cut",
        vec![
            delta_event("evt-1", "sess-rw-cut", "one", T + 1000),
            delta_event("evt-2", "sess-rw-cut", "two", T + 2000),
            delta_event("evt-3", "sess-rw-cut", "three", T + 3000),
        ],
    )
    .await;
    assert_eq!(resp["result"]["accepted"], 3);

    add_message(
        &db.store,
        "m1",
        "sess-rw-cut",
        1,
        "l1",
        "user",
        "before must stay",
        T + 1000,
    )
    .await;
    db.store
        .mark_message_invoked("sess-rw-cut", "m1", T + 1200)
        .await
        .expect("mark the kept prompt taken");
    add_message(
        &db.store,
        "m2",
        "sess-rw-cut",
        2,
        "l2",
        "assistant",
        "before too",
        T + 1500,
    )
    .await;
    add_message(
        &db.store,
        "m3",
        "sess-rw-cut",
        3,
        "l3",
        "user",
        "after must go",
        T + 2500,
    )
    .await;

    // Rewind to the second event: everything created after its timestamp leaves.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw-cut/rewind",
        json!({"toSeq": 2}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "rewind: {body}");
    assert_eq!(body["session"]["epoch"], 1);
    assert_eq!(body["session"]["lastSeq"], 2);

    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw-cut/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "messages: {body}");
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2, "only the kept messages remain: {body}");
    assert_eq!(messages[0]["id"], "m1");
    assert_eq!(messages[1]["id"], "m2");

    // Its search row is gone with it, not left pointing at a deleted message.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw-cut/messages/search?q=after",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "search: {body}");
    assert!(
        body["messages"].as_array().unwrap().is_empty(),
        "deleted message's search row: {body}"
    );

    // The native session id is forgotten, other metadata stays, and the kept
    // conversation is seeded for the fresh native session.
    let stored = db.store.get_session("sess-rw-cut").await.unwrap().unwrap();
    let metadata = stored.metadata.as_ref().expect("metadata");
    assert!(
        metadata.get("dshSessionId").is_none(),
        "native id should be cleared: {metadata}"
    );
    assert_eq!(metadata["kept"], "as it was");
    assert_eq!(
        metadata["seedHistory"],
        json!([
            {"role": "user", "text": "before must stay"},
            {"role": "assistant", "text": "before too"}
        ]),
        "seed history should name the kept rows: {metadata}"
    );

    // Rewinding to 0 empties the timeline and drops the seed as well.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw-cut/rewind",
        json!({"toSeq": 0}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "rewind to 0: {body}");
    assert_eq!(body["session"]["epoch"], 2);
    assert_eq!(body["session"]["lastSeq"], 0);
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-rw-cut/messages",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "messages after clear: {body}");
    assert!(
        body["messages"].as_array().unwrap().is_empty(),
        "message rows: {body}"
    );
    let stored = db.store.get_session("sess-rw-cut").await.unwrap().unwrap();
    let metadata = stored.metadata.as_ref().expect("metadata");
    assert!(
        metadata.get("seedHistory").is_none(),
        "empty conversation has no seed: {metadata}"
    );
    assert_eq!(metadata["kept"], "as it was");

    hub.abort();
    db.cleanup().await;
}
