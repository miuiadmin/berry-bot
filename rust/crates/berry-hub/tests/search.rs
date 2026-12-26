//! Integration tests for the REST search endpoints:
//! `GET /api/v1/search` and `GET /api/v1/sessions/{id}/messages/search`.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::NewMessage;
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
) -> Value {
    let resp = client
        .post(hub.url("/api/v1/auth/register"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"username": username, "password": password, "namespace": namespace}))
        .send()
        .await
        .expect("register request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 201, "register {username}: {body}");
    body["user"].clone()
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

async fn patch_title(client: &Client, hub: &Hub, bearer: &str, session_id: &str, title: &str) {
    let resp = client
        .patch(hub.url(&format!("/api/v1/sessions/{session_id}")))
        .bearer_auth(bearer)
        .json(&json!({"title": title}))
        .send()
        .await
        .expect("patch title request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 200, "patch title: {body}");
}

async fn add_message(
    store: &berry_store::Store,
    id: &str,
    session_id: &str,
    seq: i64,
    role: &str,
    text: &str,
    created_at: i64,
) {
    store
        .insert_message(NewMessage {
            id: id.to_string(),
            session_id: session_id.to_string(),
            seq,
            local_id: None,
            role: Some(role.to_string()),
            content: json!({"type": "text", "text": text}),
            created_at,
        })
        .await
        .expect("insert message");
}

/// Percent-encode one query value (UTF-8), so Chinese queries and reserved
/// characters survive URL parsing without extra crate features.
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

fn build_url(hub: &Hub, path: &str, params: &[(&str, &str)]) -> String {
    let mut url = hub.url(path);
    if !params.is_empty() {
        url.push('?');
        let encoded: Vec<String> = params
            .iter()
            .map(|(k, v)| format!("{}={}", encode_query(k), encode_query(v)))
            .collect();
        url.push_str(&encoded.join("&"));
    }
    url
}

async fn search_get(
    client: &Client,
    hub: &Hub,
    params: &[(&str, &str)],
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut req = client.get(build_url(hub, "/api/v1/search", params));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    json_response(req.send().await.expect("search GET request")).await
}

async fn session_search_get(
    client: &Client,
    hub: &Hub,
    session_id: &str,
    params: &[(&str, &str)],
    bearer: Option<&str>,
) -> (u16, Value) {
    let path = format!("/api/v1/sessions/{session_id}/messages/search");
    let mut req = client.get(build_url(hub, &path, params));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    json_response(req.send().await.expect("session search GET request")).await
}

fn message_ids(body: &Value) -> Vec<String> {
    body["messages"]
        .as_array()
        .unwrap_or_else(|| panic!("messages array missing: {body}"))
        .iter()
        .map(|m| m["messageId"].as_str().expect("messageId").to_string())
        .collect()
}

fn session_ids(body: &Value) -> Vec<String> {
    body["sessions"]
        .as_array()
        .unwrap_or_else(|| panic!("sessions array missing: {body}"))
        .iter()
        .map(|s| s["id"].as_str().expect("session id").to_string())
        .collect()
}

// ---------------------------------------------------------------------------
// 1. Auth + query validation
// ---------------------------------------------------------------------------

#[tokio::test]
async fn search_requires_auth_and_validates_query() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping search_requires_auth_and_validates_query: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    let session = create_session(&client, &hub, CLIENT_TOKEN, json!({"tag": "auth-check"})).await;
    let sid = session["id"].as_str().unwrap();

    // Missing token -> 401 unauthorized.
    let (status, body) = search_get(&client, &hub, &[("q", "hello")], None).await;
    assert_eq!(status, 401, "search without token: {body}");
    assert_eq!(body["error"]["code"], "unauthorized");
    let (status, body) = session_search_get(&client, &hub, sid, &[("q", "hello")], None).await;
    assert_eq!(status, 401, "session search without token: {body}");
    assert_eq!(body["error"]["code"], "unauthorized");

    // Invalid token -> 401.
    let (status, _) = search_get(&client, &hub, &[("q", "hello")], Some("bogus-token")).await;
    assert_eq!(status, 401);

    // Missing / blank / whitespace-only q -> 400 invalid_query.
    for params in [
        vec![],
        vec![("q", "")],
        vec![("q", "   ")],
        vec![("q", "\t\n ")],
    ] {
        let (status, body) = search_get(&client, &hub, &params, Some(CLIENT_TOKEN)).await;
        assert_eq!(status, 400, "params {params:?}: {body}");
        assert_eq!(body["error"]["code"], "invalid_query", "params {params:?}");
        let (status, body) =
            session_search_get(&client, &hub, sid, &params, Some(CLIENT_TOKEN)).await;
        assert_eq!(status, 400, "session params {params:?}: {body}");
        assert_eq!(body["error"]["code"], "invalid_query");
    }

    // Over-long q (> 200 chars) -> 400 invalid_query; exactly 200 is accepted.
    let too_long = "a".repeat(201);
    let (status, body) = search_get(&client, &hub, &[("q", &too_long)], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 400, "201 chars: {body}");
    assert_eq!(body["error"]["code"], "invalid_query");
    let at_limit = "a".repeat(200);
    let (status, body) = search_get(&client, &hub, &[("q", &at_limit)], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "200 chars accepted: {body}");
    assert!(body["sessions"].is_array());
    assert!(body["messages"].is_array());

    // Unknown session on the session-scoped endpoint -> 404 session_not_found.
    let (status, body) = session_search_get(
        &client,
        &hub,
        "missing-session",
        &[("q", "hello")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. Namespace isolation: Admin sees all, User only own namespace
// ---------------------------------------------------------------------------

#[tokio::test]
async fn search_namespace_isolation_admin_vs_user() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping search_namespace_isolation_admin_vs_user: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    register_user(&client, &hub, "alice", "password123", "ns-a").await;
    register_user(&client, &hub, "bob", "password123", "ns-b").await;
    let token_a = login_token(&client, &hub, "alice", "password123").await;
    let token_b = login_token(&client, &hub, "bob", "password123").await;

    // Sessions per namespace, tagged/titled so session search can hit them.
    let sess_a1 = create_session(
        &client,
        &hub,
        &token_a,
        json!({"sessionId": "sess-a-1", "tag": "alpha-notes"}),
    )
    .await;
    assert_eq!(sess_a1["namespace"], "ns-a");
    patch_title(&client, &hub, &token_a, "sess-a-1", "Alice 火锅笔记").await;
    let sess_a2 = create_session(
        &client,
        &hub,
        &token_a,
        json!({"sessionId": "sess-a-2", "tag": "alpha-two"}),
    )
    .await;
    assert_eq!(sess_a2["namespace"], "ns-a");
    let sess_b1 = create_session(
        &client,
        &hub,
        &token_b,
        json!({"sessionId": "sess-b-1", "tag": "alpha-notes-b"}),
    )
    .await;
    assert_eq!(sess_b1["namespace"], "ns-b");
    patch_title(&client, &hub, &token_b, "sess-b-1", "Bob 火锅计划").await;

    // Messages in both namespaces.
    add_message(
        &db.store,
        "m-a1",
        "sess-a-1",
        1,
        "user",
        "今天下午我们去北京路吃火锅，晚上还要去逛街",
        1_700_000_000_101,
    )
    .await;
    add_message(
        &db.store,
        "m-a2",
        "sess-a-1",
        2,
        "assistant",
        "hello world alpha search result",
        1_700_000_000_102,
    )
    .await;
    add_message(
        &db.store,
        "m-a3",
        "sess-a-2",
        1,
        "user",
        "第二会话的火锅记录，只有 A 能看到",
        1_700_000_000_103,
    )
    .await;
    add_message(
        &db.store,
        "m-b1",
        "sess-b-1",
        1,
        "user",
        "Bob 的秘制火锅配方，绝对不能泄漏",
        1_700_000_000_104,
    )
    .await;

    // --- Admin searches every namespace ---
    let (status, body) = search_get(&client, &hub, &[("q", "火锅")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin 火锅: {body}");
    let mut ids = message_ids(&body);
    ids.sort();
    assert_eq!(
        ids,
        vec!["m-a1", "m-a3", "m-b1"],
        "admin message hits: {body}"
    );
    let mut sids = session_ids(&body);
    sids.sort();
    assert_eq!(
        sids,
        vec!["sess-a-1", "sess-b-1"],
        "admin session hits: {body}"
    );

    // Admin hit shape: camelCase fields + snippet + session info.
    let hits = body["messages"].as_array().unwrap();
    let a1 = hits.iter().find(|h| h["messageId"] == "m-a1").unwrap();
    assert_eq!(a1["sessionId"], "sess-a-1");
    assert_eq!(a1["seq"], 1);
    assert_eq!(a1["role"], "user");
    assert_eq!(a1["createdAt"], 1_700_000_000_101i64);
    assert_eq!(a1["sessionTag"], "alpha-notes");
    assert_eq!(a1["sessionTitle"], "Alice 火锅笔记");
    assert!(a1["snippet"].as_str().unwrap().contains("火锅"), "{a1}");
    assert!(
        a1.get("message_id").is_none(),
        "wire keys must be camelCase"
    );

    // --- User A only sees ns-a ---
    let (status, body) = search_get(&client, &hub, &[("q", "火锅")], Some(&token_a)).await;
    assert_eq!(status, 200, "alice 火锅: {body}");
    let mut ids = message_ids(&body);
    ids.sort();
    assert_eq!(
        ids,
        vec!["m-a1", "m-a3"],
        "A must not see B's message: {body}"
    );
    assert_eq!(
        session_ids(&body),
        vec!["sess-a-1"],
        "A session hits: {body}"
    );
    // No snippet/title leakage from Bob's namespace anywhere in the response.
    let raw = body.to_string();
    assert!(!raw.contains("秘制"), "B's snippet leaked: {raw}");
    assert!(!raw.contains("Bob"), "B's title leaked: {raw}");
    assert!(!raw.contains("sess-b-1"), "B's session leaked: {raw}");

    // A searching for a term unique to B gets nothing at all.
    let (status, body) = search_get(&client, &hub, &[("q", "秘制配方")], Some(&token_a)).await;
    assert_eq!(status, 200);
    assert!(
        message_ids(&body).is_empty(),
        "A must not hit B's text: {body}"
    );
    assert!(session_ids(&body).is_empty(), "{body}");

    // B sees its own namespace only.
    let (status, body) = search_get(&client, &hub, &[("q", "火锅")], Some(&token_b)).await;
    assert_eq!(status, 200, "bob 火锅: {body}");
    assert_eq!(message_ids(&body), vec!["m-b1"]);
    assert_eq!(session_ids(&body), vec!["sess-b-1"]);

    // --- sessionId filter ---
    // A scoped to its own session a2: only a2's message, sessions empty.
    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "火锅"), ("sessionId", "sess-a-2")],
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "A sessionId=a2: {body}");
    assert_eq!(message_ids(&body), vec!["m-a3"]);
    assert!(session_ids(&body).is_empty(), "sessionId scope: {body}");

    // A scoped to a1: only a1's matching message.
    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "火锅"), ("sessionId", "sess-a-1")],
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "A sessionId=a1: {body}");
    assert_eq!(message_ids(&body), vec!["m-a1"]);
    assert!(session_ids(&body).is_empty());

    // A asking for B's session -> 404 session_not_found (not an empty result).
    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "火锅"), ("sessionId", "sess-b-1")],
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 404, "A sessionId=B: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    // Admin scoped to B's session gets B's message only.
    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "火锅"), ("sessionId", "sess-b-1")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin sessionId=b1: {body}");
    assert_eq!(message_ids(&body), vec!["m-b1"]);
    assert!(session_ids(&body).is_empty());

    // Unknown sessionId -> 404 for everyone.
    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "火锅"), ("sessionId", "sess-missing")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    // --- session metadata search: tag / title substring ---
    let (status, body) = search_get(&client, &hub, &[("q", "alpha")], Some(&token_a)).await;
    assert_eq!(status, 200, "A tag search: {body}");
    let mut sids = session_ids(&body);
    sids.sort();
    assert_eq!(sids, vec!["sess-a-1", "sess-a-2"]);
    assert!(
        !body.to_string().contains("sess-b-1"),
        "A must not see B's tag hit: {body}"
    );

    let (status, body) = search_get(&client, &hub, &[("q", "alpha")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin tag search: {body}");
    let mut sids = session_ids(&body);
    sids.sort();
    assert_eq!(sids, vec!["sess-a-1", "sess-a-2", "sess-b-1"]);

    // English message text via admin.
    let (status, body) =
        search_get(&client, &hub, &[("q", "hello world")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200);
    assert_eq!(message_ids(&body), vec!["m-a2"]);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Limit defaults and clamping
// ---------------------------------------------------------------------------

#[tokio::test]
async fn search_limit_defaults_and_clamps() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping search_limit_defaults_and_clamps: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    let session = create_session(
        &client,
        &hub,
        CLIENT_TOKEN,
        json!({"tag": "批量搜索测试-tag"}),
    )
    .await;
    let sid = session["id"].as_str().unwrap().to_string();

    // 105 matching messages with distinct created_at values (newest last).
    for i in 1..=105 {
        add_message(
            &db.store,
            &format!("lm-{i:03}"),
            &sid,
            i,
            "user",
            "批量搜索测试共用文本",
            10_000 + i,
        )
        .await;
    }
    // Two more sessions whose tags also contain the query (3 session hits).
    for i in 1..=2 {
        create_session(
            &client,
            &hub,
            CLIENT_TOKEN,
            json!({"tag": format!("批量搜索测试-extra-{i}")}),
        )
        .await;
    }

    // Default limit = 20.
    let (status, body) =
        search_get(&client, &hub, &[("q", "批量搜索测试")], Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        message_ids(&body).len(),
        20,
        "default message limit: {body}"
    );
    assert_eq!(
        session_ids(&body).len(),
        3,
        "sessions unaffected below default: {body}"
    );
    // Relevance ties fall back to newest created_at first.
    assert_eq!(message_ids(&body)[0], "lm-105");
    assert_eq!(message_ids(&body)[1], "lm-104");

    // limit=2 -> 2 messages, 2 sessions.
    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "批量搜索测试"), ("limit", "2")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(message_ids(&body), vec!["lm-105", "lm-104"]);
    assert_eq!(session_ids(&body).len(), 2);

    // limit=0 and negative limits clamp up to 1.
    for raw in ["0", "-5"] {
        let (status, body) = search_get(
            &client,
            &hub,
            &[("q", "批量搜索测试"), ("limit", raw)],
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 200, "limit={raw}: {body}");
        assert_eq!(message_ids(&body), vec!["lm-105"], "limit={raw}: {body}");
        assert_eq!(session_ids(&body).len(), 1, "limit={raw}: {body}");
    }

    // Huge / garbage limits clamp to the 1..=100 range (garbage -> default).
    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "批量搜索测试"), ("limit", "1000")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        message_ids(&body).len(),
        100,
        "limit clamped to 100: {body}"
    );

    let (status, body) = search_get(
        &client,
        &hub,
        &[("q", "批量搜索测试"), ("limit", "not-a-number")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        message_ids(&body).len(),
        20,
        "garbage limit -> default: {body}"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. Session-scoped endpoint `/api/v1/sessions/{id}/messages/search`
// ---------------------------------------------------------------------------

#[tokio::test]
async fn session_scoped_message_search_endpoint() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping session_scoped_message_search_endpoint: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    register_user(&client, &hub, "alice", "password123", "ns-a").await;
    register_user(&client, &hub, "bob", "password123", "ns-b").await;
    let token_a = login_token(&client, &hub, "alice", "password123").await;
    let token_b = login_token(&client, &hub, "bob", "password123").await;

    create_session(
        &client,
        &hub,
        &token_a,
        json!({"sessionId": "sess-a-1", "tag": "a1"}),
    )
    .await;
    create_session(
        &client,
        &hub,
        &token_a,
        json!({"sessionId": "sess-a-2", "tag": "a2"}),
    )
    .await;
    create_session(
        &client,
        &hub,
        &token_b,
        json!({"sessionId": "sess-b-1", "tag": "b1"}),
    )
    .await;

    add_message(
        &db.store,
        "m-a1",
        "sess-a-1",
        1,
        "user",
        "sess-a-1 的火锅消息",
        1_000,
    )
    .await;
    add_message(
        &db.store,
        "m-a2",
        "sess-a-2",
        1,
        "assistant",
        "sess-a-2 的火锅消息",
        2_000,
    )
    .await;
    add_message(
        &db.store,
        "m-b1",
        "sess-b-1",
        1,
        "user",
        "sess-b-1 的火锅消息",
        3_000,
    )
    .await;

    // Owner searches its own session: only that session's messages.
    let (status, body) =
        session_search_get(&client, &hub, "sess-a-2", &[("q", "火锅")], Some(&token_a)).await;
    assert_eq!(status, 200, "A own session: {body}");
    assert_eq!(message_ids(&body), vec!["m-a2"]);
    assert!(session_ids(&body).is_empty());

    // Cross-namespace session -> 404 session_not_found.
    let (status, body) =
        session_search_get(&client, &hub, "sess-b-1", &[("q", "火锅")], Some(&token_a)).await;
    assert_eq!(status, 404, "A on B session: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    // B can search its own session.
    let (status, body) =
        session_search_get(&client, &hub, "sess-b-1", &[("q", "火锅")], Some(&token_b)).await;
    assert_eq!(status, 200);
    assert_eq!(message_ids(&body), vec!["m-b1"]);

    // Admin can search any session.
    let (status, body) = session_search_get(
        &client,
        &hub,
        "sess-a-1",
        &[("q", "火锅")],
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin session search: {body}");
    assert_eq!(message_ids(&body), vec!["m-a1"]);

    // limit applies here too.
    let (status, body) = session_search_get(
        &client,
        &hub,
        "sess-a-1",
        &[("q", "火锅"), ("limit", "0")],
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(message_ids(&body).len(), 1);

    // Invalid query -> 400 invalid_query.
    let (status, body) =
        session_search_get(&client, &hub, "sess-a-1", &[("q", " ")], Some(&token_a)).await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_query");

    hub.abort();
    db.cleanup().await;
}
