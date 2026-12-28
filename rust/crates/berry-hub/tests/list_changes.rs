//! The sessions of a scope as they change — `client.subscribe` with a scope
//! and `hub.sessions.changed` — and a patch of a session's metadata as a merge.

mod common;

use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);
/// Longer than the hub gathers changes for before it tells of them; short
/// enough to say "nothing came".
const QUIET: Duration = Duration::from_millis(800);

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

fn turn_started_event(event_id: &str, session_id: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".to_string()),
            started_modes: None,
            model: None,
            attempt: None,
        },
    )
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn request(
    client: &Client,
    hub: &Hub,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
    bearer: &str,
) -> (u16, Value) {
    let mut req = client.request(method, hub.url(path)).bearer_auth(bearer);
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("request");
    let status = resp.status().as_u16();
    let value = resp.json().await.unwrap_or(Value::Null);
    (status, value)
}

/// The next `hub.sessions.changed`, as (session id, reasons).
async fn next_change(ws: &mut Ws) -> Vec<(String, Vec<String>)> {
    let frame = recv_until_method(ws, "hub.sessions.changed", WAIT)
        .await
        .expect("hub.sessions.changed");
    frame["params"]["sessions"]
        .as_array()
        .expect("sessions")
        .iter()
        .map(|change| {
            (
                change["sessionId"].as_str().expect("sessionId").to_string(),
                change["reasons"]
                    .as_array()
                    .expect("reasons")
                    .iter()
                    .map(|reason| reason.as_str().expect("reason").to_string())
                    .collect(),
            )
        })
        .collect()
}

#[tokio::test]
async fn a_scope_watcher_is_told_of_what_a_list_row_shows() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping a_scope_watcher_is_told_of_what_a_list_row_shows: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (_, body) = request(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/sessions",
        Some(json!({"machineId": "m1", "metadata": {"a": 1, "b": 1}})),
        CLIENT_TOKEN,
    )
    .await;
    let id = body["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let mut watcher = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("client ws");
    send_json(
        &mut watcher,
        &json!({"method": "client.subscribe", "params": {"scope": "namespace"}}),
    )
    .await;
    let subscribed = recv_until_method(&mut watcher, "hub.subscribed", WAIT)
        .await
        .expect("hub.subscribed");
    assert_eq!(subscribed["params"]["scope"], "namespace");

    // A title is a change a list's row shows.
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &format!("/api/v1/sessions/{id}"),
        Some(json!({"title": "改过的标题"})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200, "patch title: {body}");
    assert_eq!(
        next_change(&mut watcher).await,
        vec![(id.clone(), vec!["session".to_string()])]
    );

    // A patch of metadata merges: the keys it does not name stay, and a key
    // set to null is removed.
    let path = format!("/api/v1/sessions/{id}");
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &path,
        Some(json!({"metadata": {"c": 3}})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200, "patch metadata: {body}");
    assert_eq!(
        next_change(&mut watcher).await,
        vec![(id.clone(), vec!["session".to_string()])]
    );
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &path,
        Some(json!({"metadata": {"a": null}})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200, "patch metadata again: {body}");
    assert_eq!(
        next_change(&mut watcher).await,
        vec![(id.clone(), vec!["session".to_string()])]
    );
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::GET,
        &path,
        None,
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["session"]["metadata"], json!({"b": 1, "c": 3}));
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &path,
        Some(json!({"metadata": "不是对象"})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 400, "a metadata that is not an object: {body}");
    assert_eq!(body["error"]["code"], "invalid_metadata");

    // `metadataPatch` is the same merge, applied after `metadata`.
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &path,
        Some(json!({"metadata": {"d": 1}, "metadataPatch": {"d": 2, "b": null}})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200, "patch both: {body}");
    assert_eq!(body["session"]["metadata"], json!({"c": 3, "d": 2}));
    assert_eq!(
        next_change(&mut watcher).await,
        vec![(id.clone(), vec!["session".to_string()])]
    );

    // The session's machine coming online is a change: a list's row says so.
    let mut runner = connect_runner(&hub, "m1").await;
    assert_eq!(
        next_change(&mut watcher).await,
        vec![(id.clone(), vec!["machine".to_string()])]
    );

    // A stream delta is no change: a list shows none of them.
    send_json(
        &mut runner,
        &event_frame(
            "e1",
            vec![
                delta_event("evt_1", &id, "一"),
                delta_event("evt_2", &id, "二"),
            ],
        ),
    )
    .await;
    let reply = recv_response(&mut runner, "e1", WAIT)
        .await
        .expect("batch response");
    assert_eq!(reply["result"]["accepted"], 2, "deltas accepted: {reply}");
    assert!(
        recv_json(&mut watcher, QUIET).await.is_none(),
        "a stream delta must not be told of"
    );

    // A turn beginning is.
    send_json(
        &mut runner,
        &event_frame("e2", vec![turn_started_event("evt_3", &id)]),
    )
    .await;
    let reply = recv_response(&mut runner, "e2", WAIT)
        .await
        .expect("batch response");
    assert_eq!(
        reply["result"]["accepted"], 1,
        "turn.started accepted: {reply}"
    );
    assert_eq!(
        next_change(&mut watcher).await,
        vec![(id.clone(), vec!["turn".to_string()])]
    );

    // Unsubscribed, the connection is told of nothing more.
    send_json(
        &mut watcher,
        &json!({"method": "client.unsubscribe", "params": {"scope": "namespace"}}),
    )
    .await;
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &path,
        Some(json!({"title": "又一个标题"})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200, "patch title again: {body}");
    assert!(
        recv_json(&mut watcher, QUIET).await.is_none(),
        "an unsubscribed connection must not be told"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn a_user_is_told_of_the_sessions_of_their_own_namespace_only() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping a_user_is_told_of_the_sessions_of_their_own_namespace_only: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/auth/register",
        Some(json!({"username": "alice", "password": "password123", "namespace": "ns-a"})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 201, "register: {body}");
    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/auth/login",
        Some(json!({"username": "alice", "password": "password123"})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200, "login: {body}");
    let alice = body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string();

    let (_, body) = request(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/sessions",
        Some(json!({"namespace": "ns-a", "machineId": "m1"})),
        &alice,
    )
    .await;
    let own = body["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();
    let (_, body) = request(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/sessions",
        Some(json!({"namespace": "ns-b", "machineId": "m1"})),
        CLIENT_TOKEN,
    )
    .await;
    let other = body["session"]["id"]
        .as_str()
        .expect("session id")
        .to_string();

    let mut watcher = connect_ws(&hub.ws_url("/ws/v1/client"), Some(&alice))
        .await
        .expect("client ws");
    // Another's namespace is not hers to be told of.
    send_json(&mut watcher, &json!({"method": "client.subscribe", "params": {"scope": "namespace", "namespace": "ns-b"}})).await;
    let refused = recv_until_method(&mut watcher, "hub.error", WAIT)
        .await
        .expect("hub.error");
    assert_eq!(refused["params"]["code"], "forbidden_namespace");
    // A scope that names no namespace is her own.
    send_json(
        &mut watcher,
        &json!({"method": "client.subscribe", "params": {"scope": "namespace"}}),
    )
    .await;
    let subscribed = recv_until_method(&mut watcher, "hub.subscribed", WAIT)
        .await
        .expect("hub.subscribed");
    assert_eq!(subscribed["params"]["namespace"], "ns-a");

    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &format!("/api/v1/sessions/{other}"),
        Some(json!({"title": "另一个命名空间"})),
        CLIENT_TOKEN,
    )
    .await;
    assert_eq!(status, 200, "patch the other session: {body}");
    assert!(
        recv_json(&mut watcher, QUIET).await.is_none(),
        "a session of another namespace must not be told of"
    );

    let (status, body) = request(
        &client,
        &hub,
        reqwest::Method::PATCH,
        &format!("/api/v1/sessions/{own}"),
        Some(json!({"title": "自己的会话"})),
        &alice,
    )
    .await;
    assert_eq!(status, 200, "patch own session: {body}");
    assert_eq!(
        next_change(&mut watcher).await,
        vec![(own.clone(), vec!["session".to_string()])]
    );

    db.cleanup().await;
}
