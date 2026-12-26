//! Integration tests for `GET /api/v1/usage` (M3 B8e usage aggregation).
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, StreamRef, UsageRecord};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    let value = resp.json().await.expect("JSON response body");
    (status, value)
}

async fn register_user(
    client: &Client,
    hub: &Hub,
    username: &str,
    password: &str,
    namespace: &str,
) {
    let resp = client
        .post(hub.url("/api/v1/auth/register"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"username": username, "password": password, "namespace": namespace}))
        .send()
        .await
        .expect("register request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 201, "register {username}: {body}");
}

async fn login_token(client: &Client, hub: &Hub, username: &str, password: &str) -> String {
    let resp = client
        .post(hub.url("/api/v1/auth/login"))
        .json(&json!({"username": username, "password": password}))
        .send()
        .await
        .expect("login request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 200, "login {username}: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn create_session(client: &Client, hub: &Hub, bearer: &str, body: Value) -> Value {
    let resp = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(bearer)
        .json(&body)
        .send()
        .await
        .expect("create session request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 200, "create session: {body}");
    body["session"].clone()
}

async fn append_usage(
    store: &berry_store::Store,
    session_id: &str,
    event_id: &str,
    timestamp: i64,
    usage: UsageRecord,
) {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::UsageUpdated { usage },
    );
    event.timestamp = timestamp;
    store
        .append_event(session_id, event)
        .await
        .expect("append usage event");
}

async fn append_non_usage(store: &berry_store::Store, session_id: &str, event_id: &str) {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: "ignored".to_string(),
            revision: None,
        },
    );
    event.timestamp = 2_500;
    store
        .append_event(session_id, event)
        .await
        .expect("append non-usage event");
}

fn encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

async fn usage_get(
    client: &Client,
    hub: &Hub,
    params: &[(&str, &str)],
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut url = hub.url("/api/v1/usage");
    if !params.is_empty() {
        url.push('?');
        let encoded: Vec<String> = params
            .iter()
            .map(|(k, v)| format!("{}={}", encode_query(k), encode_query(v)))
            .collect();
        url.push_str(&encoded.join("&"));
    }
    let mut req = client.get(url);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    json_response(req.send().await.expect("usage GET request")).await
}

/// Create the standard fixture: users alice (ns-a) / bob (ns-b), sessions
/// `sess-a-1` / `sess-a-2` / `sess-b-1`, and four usage events plus a
/// non-usage event that must be ignored.
async fn seed_fixture(db: &TempDb, hub: &Hub) -> (String, String) {
    let client = Client::new();
    register_user(&client, hub, "alice", "password123", "ns-a").await;
    register_user(&client, hub, "bob", "password123", "ns-b").await;
    let token_a = login_token(&client, hub, "alice", "password123").await;
    let token_b = login_token(&client, hub, "bob", "password123").await;

    let s_a1 = create_session(
        &client,
        hub,
        &token_a,
        json!({"sessionId": "sess-a-1", "tag": "a1"}),
    )
    .await;
    assert_eq!(s_a1["namespace"], "ns-a");
    let s_a2 = create_session(
        &client,
        hub,
        &token_a,
        json!({"sessionId": "sess-a-2", "tag": "a2"}),
    )
    .await;
    assert_eq!(s_a2["namespace"], "ns-a");
    let s_b1 = create_session(
        &client,
        hub,
        &token_b,
        json!({"sessionId": "sess-b-1", "tag": "b1"}),
    )
    .await;
    assert_eq!(s_b1["namespace"], "ns-b");

    append_usage(
        &db.store,
        "sess-a-1",
        "u-a1",
        1000,
        UsageRecord {
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: Some(160),
            thought_tokens: Some(10),
            cache_read_tokens: Some(5),
            cache_creation_tokens: Some(3),
            model: Some("glm-5.4".to_string()),
            ..Default::default()
        },
    )
    .await;
    append_usage(
        &db.store,
        "sess-a-1",
        "u-a2",
        2000,
        UsageRecord {
            input_tokens: 10,
            output_tokens: 5,
            model: Some("glm-5.3-flash".to_string()),
            ..Default::default()
        },
    )
    .await;
    append_usage(
        &db.store,
        "sess-a-2",
        "u-a3",
        2000,
        UsageRecord {
            input_tokens: 20,
            output_tokens: 30,
            total_tokens: Some(50),
            model: Some("glm-5.4".to_string()),
            ..Default::default()
        },
    )
    .await;
    append_usage(
        &db.store,
        "sess-b-1",
        "u-b1",
        3000,
        UsageRecord {
            input_tokens: 7,
            output_tokens: 8,
            total_tokens: Some(15),
            ..Default::default()
        },
    )
    .await;
    append_non_usage(&db.store, "sess-b-1", "msg-b1").await;

    (token_a, token_b)
}

// ---------------------------------------------------------------------------
// 1. Auth + query validation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn usage_requires_auth_and_validates_query() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping usage_requires_auth_and_validates_query: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Missing / invalid token -> 401 unauthorized; runner token is not a client token.
    for token in [None, Some("bogus-token"), Some(RUNNER_TOKEN)] {
        let (status, body) = usage_get(&client, &hub, &[], token).await;
        assert_eq!(status, 401, "token {token:?}: {body}");
        assert_eq!(body["error"]["code"], "unauthorized");
    }

    // Non-integer from / to -> 400 invalid_query.
    for params in [
        vec![("from", "abc")],
        vec![("to", "1.5")],
        vec![("from", "-1.5")],
    ] {
        let (status, body) = usage_get(&client, &hub, &params, Some(CLIENT_TOKEN)).await;
        assert_eq!(status, 400, "params {params:?}: {body}");
        assert_eq!(body["error"]["code"], "invalid_query", "params {params:?}");
    }

    // from > to -> 400 invalid_query.
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("from", "5000"), ("to", "1000")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_query");

    // Invalid time is rejected even when sessionId is supplied.
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "missing"), ("from", "nope")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_query");

    // Blank from/to are treated as absent.
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("from", ""), ("to", "   ")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "{body}");

    // Unknown sessionId -> 404 session_not_found (admin).
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "sess-missing")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Namespace isolation: User pinned to own namespace, Admin filters/all
// ---------------------------------------------------------------------------

#[tokio::test]
async fn usage_namespace_isolation_admin_vs_user() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping usage_namespace_isolation_admin_vs_user: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (token_a, token_b) = seed_fixture(&db, &hub).await;

    // --- User A: pinned to ns-a even when asking for ns-b ---
    for params in [
        vec![],
        vec![("namespace", "ns-b")],
        vec![("namespace", "ns-a")],
    ] {
        let (status, body) = usage_get(&client, &hub, &params, Some(&token_a)).await;
        assert_eq!(status, 200, "alice params {params:?}: {body}");
        assert_eq!(body["events"], 3, "alice params {params:?}: {body}");
        assert_eq!(body["inputTokens"], 130, "{body}");
        assert_eq!(body["outputTokens"], 85, "{body}");
        assert_eq!(body["totalTokens"], 225, "{body}");
        assert_eq!(body["thoughtTokens"], 10, "{body}");
        assert_eq!(body["cacheReadTokens"], 5, "{body}");
        assert_eq!(body["cacheCreationTokens"], 3, "{body}");
        assert_eq!(body["firstTimestamp"], 1000, "{body}");
        assert_eq!(body["lastTimestamp"], 2000, "{body}");
        let models = body["byModel"].as_array().expect("byModel array");
        assert_eq!(models.len(), 2, "{body}");
        assert_eq!(models[0]["model"], "glm-5.3-flash", "{body}");
        assert_eq!(models[1]["model"], "glm-5.4", "{body}");
        assert_eq!(models[1]["inputTokens"], 120, "{body}");
        assert_eq!(models[1]["outputTokens"], 80, "{body}");
        assert_eq!(models[1]["totalTokens"], 210, "{body}");
        assert_eq!(models[1]["thoughtTokens"], 10, "{body}");
        assert_eq!(models[1]["cacheReadTokens"], 5, "{body}");
        assert_eq!(models[1]["cacheCreationTokens"], 3, "{body}");
        assert_eq!(models[1]["events"], 2, "{body}");
        // No leakage of ns-b data.
        let raw = body.to_string();
        assert!(!raw.contains("sess-b"), "ns-b leaked: {raw}");
        assert!(
            body.get("by_model").is_none(),
            "wire keys must be camelCase"
        );
    }

    // --- User B: only ns-b (1 event, unknown model) ---
    let (status, body) = usage_get(&client, &hub, &[("namespace", "ns-a")], Some(&token_b)).await;
    assert_eq!(status, 200, "bob: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["inputTokens"], 7, "{body}");
    assert_eq!(body["outputTokens"], 8, "{body}");
    assert_eq!(body["totalTokens"], 15, "{body}");
    assert_eq!(body["thoughtTokens"], 0, "{body}");
    assert_eq!(body["firstTimestamp"], 3000, "{body}");
    assert_eq!(body["lastTimestamp"], 3000, "{body}");
    assert_eq!(body["byModel"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(body["byModel"][0]["model"], "unknown", "{body}");

    // --- Admin: all namespaces by default ---
    let (status, body) = usage_get(&client, &hub, &[], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin all: {body}");
    assert_eq!(body["events"], 4, "{body}");
    assert_eq!(body["inputTokens"], 137, "{body}");
    assert_eq!(body["outputTokens"], 93, "{body}");
    assert_eq!(body["totalTokens"], 240, "{body}");
    assert_eq!(body["thoughtTokens"], 10, "{body}");
    assert_eq!(body["cacheReadTokens"], 5, "{body}");
    assert_eq!(body["cacheCreationTokens"], 3, "{body}");
    assert_eq!(body["firstTimestamp"], 1000, "{body}");
    assert_eq!(body["lastTimestamp"], 3000, "{body}");
    let models: Vec<&str> = body["byModel"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["model"].as_str().unwrap())
        .collect();
    assert_eq!(
        models,
        vec!["glm-5.3-flash", "glm-5.4", "unknown"],
        "{body}"
    );

    // --- Admin namespace filters ---
    let (status, body) =
        usage_get(&client, &hub, &[("namespace", "ns-a")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin ns-a: {body}");
    assert_eq!(body["events"], 3, "{body}");
    assert_eq!(body["totalTokens"], 225, "{body}");

    let (status, body) =
        usage_get(&client, &hub, &[("namespace", "ns-b")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin ns-b: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["totalTokens"], 15, "{body}");
    assert_eq!(body["byModel"][0]["model"], "unknown", "{body}");

    let (status, body) = usage_get(
        &client,
        &hub,
        &[("namespace", "ns-missing")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin missing ns: {body}");
    assert_eq!(body["events"], 0, "{body}");
    assert_eq!(body["inputTokens"], 0, "{body}");
    assert_eq!(body["totalTokens"], 0, "{body}");
    assert!(body["firstTimestamp"].is_null(), "{body}");
    assert!(body["lastTimestamp"].is_null(), "{body}");
    assert_eq!(body["byModel"], json!([]), "{body}");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. sessionId filter, authorization, from/to windows
// ---------------------------------------------------------------------------

#[tokio::test]
async fn usage_session_filter_windows_and_authz() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping usage_session_filter_windows_and_authz: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (token_a, token_b) = seed_fixture(&db, &hub).await;

    // Admin scoped to sess-a-1.
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "sess-a-1")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin sess-a-1: {body}");
    assert_eq!(body["events"], 2, "{body}");
    assert_eq!(body["inputTokens"], 110, "{body}");
    assert_eq!(body["outputTokens"], 55, "{body}");
    assert_eq!(body["totalTokens"], 175, "{body}");
    assert_eq!(body["thoughtTokens"], 10, "{body}");
    assert_eq!(body["firstTimestamp"], 1000, "{body}");
    assert_eq!(body["lastTimestamp"], 2000, "{body}");

    // sessionId takes precedence over a query namespace (admin: ns-b ignored).
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "sess-a-1"), ("namespace", "ns-b")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin sess-a-1 + ns-b: {body}");
    assert_eq!(body["events"], 2, "{body}");
    assert_eq!(body["totalTokens"], 175, "{body}");

    // User A scoped to own sess-a-2 (namespace=ns-b also ignored).
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "sess-a-2"), ("namespace", "ns-b")],
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "alice sess-a-2: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["inputTokens"], 20, "{body}");
    assert_eq!(body["outputTokens"], 30, "{body}");
    assert_eq!(body["totalTokens"], 50, "{body}");
    assert_eq!(body["byModel"].as_array().unwrap().len(), 1, "{body}");
    assert_eq!(body["byModel"][0]["model"], "glm-5.4", "{body}");

    // User A on B's session -> 404 session_not_found (even with namespace).
    for params in [
        vec![("sessionId", "sess-b-1")],
        vec![("sessionId", "sess-b-1"), ("namespace", "ns-a")],
    ] {
        let (status, body) = usage_get(&client, &hub, &params, Some(&token_a)).await;
        assert_eq!(status, 404, "alice params {params:?}: {body}");
        assert_eq!(body["error"]["code"], "session_not_found");
    }

    // User B scoped to own sess-b-1; Admin can read any session.
    let (status, body) =
        usage_get(&client, &hub, &[("sessionId", "sess-b-1")], Some(&token_b)).await;
    assert_eq!(status, 200, "bob sess-b-1: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["totalTokens"], 15, "{body}");
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "sess-b-1")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin sess-b-1: {body}");
    assert_eq!(body["events"], 1, "{body}");

    // --- from/to windows (inclusive) ---
    // Admin 2000..=2000: events at ts 2000 across both ns-a sessions.
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("from", "2000"), ("to", "2000")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin 2000..=2000: {body}");
    assert_eq!(body["events"], 2, "{body}");
    assert_eq!(body["inputTokens"], 30, "{body}");
    assert_eq!(body["outputTokens"], 35, "{body}");
    assert_eq!(body["totalTokens"], 65, "{body}");
    assert_eq!(body["firstTimestamp"], 2000, "{body}");
    assert_eq!(body["lastTimestamp"], 2000, "{body}");

    // sessionId + window: sess-a-1 2000..=2000 -> only u-a2.
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "sess-a-1"), ("from", "2000"), ("to", "2000")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin sess-a-1 2000..=2000: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["inputTokens"], 10, "{body}");
    assert_eq!(body["totalTokens"], 15, "{body}");
    assert_eq!(body["byModel"][0]["model"], "glm-5.3-flash", "{body}");

    // from=2001 -> only u-b1 (ts 3000).
    let (status, body) = usage_get(&client, &hub, &[("from", "2001")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin from=2001: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["inputTokens"], 7, "{body}");
    assert_eq!(body["firstTimestamp"], 3000, "{body}");

    // to=1500 -> only u-a1 (ts 1000).
    let (status, body) = usage_get(&client, &hub, &[("to", "1500")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin to=1500: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["inputTokens"], 100, "{body}");
    assert_eq!(body["totalTokens"], 160, "{body}");

    // Window with no matches -> all zero, null timestamps, empty byModel.
    let (status, body) = usage_get(&client, &hub, &[("from", "4000")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin from=4000: {body}");
    assert_eq!(body["events"], 0, "{body}");
    assert_eq!(body["inputTokens"], 0, "{body}");
    assert_eq!(body["outputTokens"], 0, "{body}");
    assert_eq!(body["cacheReadTokens"], 0, "{body}");
    assert_eq!(body["cacheCreationTokens"], 0, "{body}");
    assert_eq!(body["thoughtTokens"], 0, "{body}");
    assert_eq!(body["totalTokens"], 0, "{body}");
    assert!(body["firstTimestamp"].is_null(), "{body}");
    assert!(body["lastTimestamp"].is_null(), "{body}");
    assert_eq!(body["byModel"], json!([]), "{body}");

    // Users combine their namespace with the window.
    let (status, body) = usage_get(&client, &hub, &[("from", "2500")], Some(&token_a)).await;
    assert_eq!(status, 200, "alice from=2500: {body}");
    assert_eq!(body["events"], 0, "alice has nothing after 2500: {body}");
    let (status, body) = usage_get(&client, &hub, &[("from", "2500")], Some(&token_b)).await;
    assert_eq!(status, 200, "bob from=2500: {body}");
    assert_eq!(body["events"], 1, "{body}");
    assert_eq!(body["totalTokens"], 15, "{body}");

    // A session with no usage events -> zeros.
    let empty = create_session(
        &client,
        &hub,
        &token_a,
        json!({"sessionId": "sess-a-empty"}),
    )
    .await;
    assert_eq!(empty["namespace"], "ns-a");
    let (status, body) = usage_get(
        &client,
        &hub,
        &[("sessionId", "sess-a-empty")],
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "alice sess-a-empty: {body}");
    assert_eq!(body["events"], 0, "{body}");
    assert_eq!(body["totalTokens"], 0, "{body}");
    assert!(body["firstTimestamp"].is_null(), "{body}");
    assert!(body["lastTimestamp"].is_null(), "{body}");
    assert_eq!(body["byModel"], json!([]), "{body}");

    hub.abort();
    db.cleanup().await;
}
