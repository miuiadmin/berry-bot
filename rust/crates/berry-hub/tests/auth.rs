//! Multi-user auth + namespace isolation integration tests (`/api/v1/auth/*`
//! and per-caller authorization across REST / SSE / WS).
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, RunnerEventBatch, StreamRef};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const WAIT: Duration = Duration::from_secs(2);

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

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
    namespace: Option<&str>,
    bearer: Option<&str>,
) -> (u16, Value) {
    let mut body = json!({"username": username, "password": password});
    if let Some(ns) = namespace {
        body["namespace"] = json!(ns);
    }
    let mut req = client.post(hub.url("/api/v1/auth/register")).json(&body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    json_response(req.send().await.expect("register request")).await
}

async fn login_user(client: &Client, hub: &Hub, username: &str, password: &str) -> (u16, Value) {
    let resp = client
        .post(hub.url("/api/v1/auth/login"))
        .json(&json!({"username": username, "password": password}))
        .send()
        .await
        .expect("login request");
    json_response(resp).await
}

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.get(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    json_response(req.send().await.expect("GET request")).await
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
    json_response(req.send().await.expect("POST request")).await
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
    json_response(req.send().await.expect("PATCH request")).await
}

async fn logout(client: &Client, hub: &Hub, bearer: Option<&str>) -> u16 {
    let mut req = client.post(hub.url("/api/v1/auth/logout"));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    req.send().await.expect("logout request").status().as_u16()
}

/// Connect a runner WS and send `runner.hello` carrying `namespace`.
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

async fn login_token(client: &Client, hub: &Hub, username: &str, password: &str) -> String {
    let (status, body) = login_user(client, hub, username, password).await;
    assert_eq!(status, 200, "login {username} failed: {body}");
    body["accessToken"]
        .as_str()
        .expect("accessToken string")
        .to_string()
}

// ---------------------------------------------------------------------------
// 1. register / login / me / logout
// ---------------------------------------------------------------------------

#[tokio::test]
async fn auth_register_login_me_logout() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping auth_register_login_me_logout: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // The static admin token may register the first user with an explicit
    // namespace (anonymous bootstrap is pinned to "default", see
    // first_user_register_without_static_client_token).
    let (status, body) = register_user(
        &client,
        &hub,
        "alice",
        "password123",
        Some("ns-a"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "first register: {body}");
    let alice = body["user"].clone();
    assert!(alice["id"].as_str().unwrap().starts_with("usr_"));
    assert_eq!(alice["username"], "alice");
    assert_eq!(alice["namespace"], "ns-a");
    assert!(alice["createdAt"].as_i64().unwrap_or(0) > 0);
    assert!(alice.get("passwordHash").is_none());
    assert!(alice.get("password").is_none());

    // Once users exist, register requires the static admin token.
    let (status, body) =
        register_user(&client, &hub, "bob", "password123", Some("ns-b"), None).await;
    assert_eq!(status, 403, "register without admin token: {body}");
    assert_eq!(body["error"]["code"], "forbidden");

    // Runner token is not the client admin token.
    let (status, _) = register_user(
        &client,
        &hub,
        "bob",
        "password123",
        Some("ns-b"),
        Some(RUNNER_TOKEN),
    )
    .await;
    assert_eq!(status, 403);

    // With the admin token it succeeds.
    let (status, body) = register_user(
        &client,
        &hub,
        "bob",
        "password123",
        Some("ns-b"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register bob: {body}");
    assert_eq!(body["user"]["username"], "bob");
    assert_eq!(body["user"]["namespace"], "ns-b");

    // Duplicate username -> 409 username_taken.
    let (status, body) = register_user(
        &client,
        &hub,
        "alice",
        "password456",
        Some("ns-x"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 409, "duplicate register: {body}");
    assert_eq!(body["error"]["code"], "username_taken");

    // Missing namespace defaults to "default".
    let (status, body) = register_user(
        &client,
        &hub,
        "charlie",
        "password123",
        None,
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201);
    assert_eq!(body["user"]["namespace"], "default");

    // Validation: short password / empty username -> 400.
    let (status, body) =
        register_user(&client, &hub, "dave", "short", None, Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_password");
    let (status, body) = register_user(
        &client,
        &hub,
        "   ",
        "password123",
        None,
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_username");

    // Wrong password and unknown user are both 401 invalid_credentials.
    let (status, body) = login_user(&client, &hub, "alice", "wrong-password").await;
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "invalid_credentials");
    let (status, body) = login_user(&client, &hub, "nobody", "password123").await;
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "invalid_credentials");

    // Successful login issues a 64-hex token and stores only its sha256.
    let (status, body) = login_user(&client, &hub, "alice", "password123").await;
    assert_eq!(status, 200, "login alice: {body}");
    let token = body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string();
    assert_eq!(token.len(), 64);
    assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(body["user"]["username"], "alice");
    assert_eq!(body["user"]["namespace"], "ns-a");
    let expires_at = body["expiresAt"].as_i64().expect("expiresAt");
    let expected_min = now_ms() + 29 * 86_400_000;
    let expected_max = now_ms() + 31 * 86_400_000;
    assert!(
        (expected_min..=expected_max).contains(&expires_at),
        "expiresAt {expires_at} should be ~30 days out"
    );
    let stored = db
        .store
        .find_valid_token(&sha256_hex(&token))
        .await
        .unwrap()
        .expect("token stored by sha256 hash");
    assert_eq!(stored.subject_kind, "user");
    assert_eq!(stored.subject_id, alice["id"].as_str().unwrap());
    assert_eq!(stored.namespace.as_deref(), Some("ns-a"));
    assert_eq!(stored.scopes, "client");
    assert_eq!(stored.expires_at, Some(expires_at));
    assert!(
        db.store.find_valid_token(&token).await.unwrap().is_none(),
        "plaintext token must never be stored as the hash"
    );

    // /me with the user token.
    let (status, body) = get_json(&client, &hub, "/api/v1/auth/me", Some(&token)).await;
    assert_eq!(status, 200, "/me user: {body}");
    assert_eq!(body["user"]["username"], "alice");
    assert_eq!(body["user"]["namespace"], "ns-a");
    assert_eq!(body["user"]["id"], alice["id"]);
    assert_eq!(body["scopes"], "client");
    assert_eq!(body["namespace"], "ns-a");

    // /me with the static admin token: {user: null, scopes: "admin"}.
    let (status, body) = get_json(&client, &hub, "/api/v1/auth/me", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "/me admin: {body}");
    assert!(body["user"].is_null());
    assert_eq!(body["scopes"], "admin");
    assert!(body.get("namespace").is_none() || body["namespace"].is_null());

    // /me without or with bogus credentials -> 401.
    let (status, body) = get_json(&client, &hub, "/api/v1/auth/me", None).await;
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "unauthorized");
    let (status, _) = get_json(&client, &hub, "/api/v1/auth/me", Some("bogus-token")).await;
    assert_eq!(status, 401);

    // A valid user token cannot register more users.
    let (status, body) =
        register_user(&client, &hub, "dave", "password123", None, Some(&token)).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"]["code"], "forbidden");

    // Logout revokes the presented user token.
    assert_eq!(logout(&client, &hub, Some(&token)).await, 204);
    let (status, body) = get_json(&client, &hub, "/api/v1/auth/me", Some(&token)).await;
    assert_eq!(status, 401, "revoked token must be rejected: {body}");
    assert_eq!(body["error"]["code"], "unauthorized");

    // A fresh login yields a new working token.
    let token2 = login_token(&client, &hub, "alice", "password123").await;
    assert_ne!(token2, token);
    let (status, _) = get_json(&client, &hub, "/api/v1/auth/me", Some(&token2)).await;
    assert_eq!(status, 200);

    // Logout with the static admin token is a no-op 204.
    assert_eq!(logout(&client, &hub, Some(CLIENT_TOKEN)).await, 204);
    let (status, _) = get_json(&client, &hub, "/api/v1/auth/me", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200);
    // Logout without credentials -> 401.
    assert_eq!(logout(&client, &hub, None).await, 401);

    // A token expired directly in the store is rejected by the hub.
    let expired_token = "expired-user-token-0123456789abcdef";
    db.store
        .create_auth_token(
            "user",
            alice["id"].as_str().unwrap(),
            Some("ns-a"),
            &sha256_hex(expired_token),
            "client",
            Some(now_ms() - 1_000),
        )
        .await
        .expect("insert expired token");
    let (status, _) = get_json(&client, &hub, "/api/v1/auth/me", Some(expired_token)).await;
    assert_eq!(status, 401, "expired token must be rejected");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 2. No static client token configured: first user flow still works, anonymous
//    requests still 401.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn first_user_register_without_static_client_token() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping first_user_register_without_static_client_token: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    // client_token = None: no static admin credential at all.
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), None).await;
    let client = Client::new();

    // Anonymous requests are still 401.
    let (status, body) = get_json(&client, &hub, "/api/v1/sessions", None).await;
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "unauthorized");
    let (status, _) = get_json(&client, &hub, "/api/v1/auth/me", Some("anything")).await;
    assert_eq!(status, 401);

    // Anonymous first-user bootstrap is pinned to the default namespace: a
    // different requested namespace is rejected and creates no user.
    let (status, body) =
        register_user(&client, &hub, "intruder", "password123", Some("ns-a"), None).await;
    assert_eq!(status, 400, "non-default anonymous bootstrap: {body}");
    assert_eq!(body["error"]["code"], "invalid_namespace");
    assert_eq!(db.store.count_users().await.unwrap(), 0);

    // First user can register without a token (namespace default).
    let (status, body) = register_user(&client, &hub, "rootless", "password123", None, None).await;
    assert_eq!(status, 201, "first user without static token: {body}");
    assert_eq!(body["user"]["namespace"], "default");
    // Even an explicit "default" namespace is accepted anonymously.
    assert_eq!(db.store.count_users().await.unwrap(), 1);

    // Second registration without any admin token is forbidden.
    let (status, body) = register_user(&client, &hub, "second", "password123", None, None).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"]["code"], "forbidden");

    // Login works and the user token opens client endpoints.
    let token = login_token(&client, &hub, "rootless", "password123").await;
    let (status, body) = get_json(&client, &hub, "/api/v1/auth/me", Some(&token)).await;
    assert_eq!(status, 200, "/me user without static token: {body}");
    assert_eq!(body["user"]["username"], "rootless");
    let (status, body) = get_json(&client, &hub, "/api/v1/sessions", Some(&token)).await;
    assert_eq!(status, 200);
    assert_eq!(body["sessions"].as_array().unwrap().len(), 0);

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 3. Namespace isolation across REST / SSE / WS for two users
// ---------------------------------------------------------------------------

#[tokio::test]
async fn user_token_namespace_isolation() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping user_token_namespace_isolation: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Two users in two namespaces (first user pinned via the admin token).
    let (status, body) = register_user(
        &client,
        &hub,
        "alice",
        "password123",
        Some("ns-a"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register alice: {body}");
    let (status, body) = register_user(
        &client,
        &hub,
        "bob",
        "password123",
        Some("ns-b"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register bob: {body}");
    let token_a = login_token(&client, &hub, "alice", "password123").await;
    let token_b = login_token(&client, &hub, "bob", "password123").await;

    // Runners register machines in their own namespaces via runner.hello.
    let mut runner_a = connect_runner_in_namespace(&hub, "m-a", "ns-a").await;
    let mut runner_b = connect_runner_in_namespace(&hub, "m-b", "ns-b").await;

    // --- machines endpoint is namespace-filtered for users ---
    let (status, body) = get_json(&client, &hub, "/api/v1/machines", Some(&token_a)).await;
    assert_eq!(status, 200, "machines for A: {body}");
    let machines: Vec<&Value> = body["machines"].as_array().unwrap().iter().collect();
    assert_eq!(machines.len(), 1, "A sees only its own machine: {body}");
    assert_eq!(machines[0]["id"], "m-a");
    assert_eq!(machines[0]["namespace"], "ns-a");

    // Explicit ?namespace= of another namespace is ignored for users.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/machines?namespace=ns-b",
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200);
    let machines = body["machines"].as_array().unwrap();
    assert_eq!(machines.len(), 1);
    assert_eq!(machines[0]["id"], "m-a");

    let (status, body) = get_json(&client, &hub, "/api/v1/machines/m-b", Some(&token_a)).await;
    assert_eq!(status, 404, "A reading B's machine: {body}");
    assert_eq!(body["error"]["code"], "machine_not_found");
    let (status, body) = get_json(&client, &hub, "/api/v1/machines/m-a", Some(&token_a)).await;
    assert_eq!(status, 200);
    assert_eq!(body["machine"]["id"], "m-a");

    let (status, body) = get_json(&client, &hub, "/api/v1/machines", Some(&token_b)).await;
    assert_eq!(status, 200);
    let machines = body["machines"].as_array().unwrap();
    assert_eq!(machines.len(), 1);
    assert_eq!(machines[0]["id"], "m-b");

    // Admin sees every namespace.
    let (status, body) = get_json(&client, &hub, "/api/v1/machines", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200);
    let ids: Vec<&str> = body["machines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert!(
        ids.contains(&"m-a") && ids.contains(&"m-b"),
        "admin machines: {body}"
    );

    // --- session creation rules ---
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-a-1", "machineId": "m-a", "tag": "a1"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "A creates session: {body}");
    assert_eq!(body["session"]["id"], "sess-a-1");
    assert_eq!(body["session"]["namespace"], "ns-a");
    assert_eq!(body["session"]["machineId"], "m-a");

    // Namespace is forced for user tokens even when omitted.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-a-2", "tag": "a2"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["session"]["namespace"], "ns-a");

    // Explicit different namespace -> 403 namespace_forbidden.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-bad", "namespace": "ns-b"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 403, "A explicit foreign namespace: {body}");
    assert_eq!(body["error"]["code"], "namespace_forbidden");

    // Unknown machine ids do not block creation.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-a-later", "machineId": "m-later"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "machine not existing yet: {body}");
    assert_eq!(body["session"]["namespace"], "ns-a");

    // B creates its own session in ns-b.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-b-1", "machineId": "m-b", "tag": "b1"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 200, "B creates session: {body}");
    assert_eq!(body["session"]["namespace"], "ns-b");

    // B can't grab A's session id via get-or-create.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-a-1"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404, "B reusing A's session id: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    // B referencing an existing machine from ns-a -> 403 machine_namespace_mismatch.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-b-bad", "machineId": "m-a"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 403, "B using A's machine: {body}");
    assert_eq!(body["error"]["code"], "machine_namespace_mismatch");

    // --- lists are namespace-scoped for users, unfiltered for admin ---
    let (status, body) = get_json(&client, &hub, "/api/v1/sessions", Some(&token_a)).await;
    assert_eq!(status, 200);
    let sessions = body["sessions"].as_array().unwrap();
    let ids: Vec<&str> = sessions.iter().map(|s| s["id"].as_str().unwrap()).collect();
    assert!(
        ids.contains(&"sess-a-1") && ids.contains(&"sess-a-2"),
        "A list: {body}"
    );
    assert!(
        !ids.contains(&"sess-b-1"),
        "A must not see B's session: {body}"
    );
    assert!(sessions.iter().all(|s| s["namespace"] == "ns-a"));

    // Asking for another namespace via query does not widen the list.
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions?namespace=ns-b",
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200);
    let sessions = body["sessions"].as_array().unwrap();
    assert!(sessions.iter().all(|s| s["namespace"] == "ns-a"));
    assert!(sessions.iter().all(|s| s["id"] != "sess-b-1"));

    let (status, body) = get_json(&client, &hub, "/api/v1/sessions", Some(&token_b)).await;
    assert_eq!(status, 200);
    let sessions = body["sessions"].as_array().unwrap();
    assert!(sessions.iter().any(|s| s["id"] == "sess-b-1"));
    assert!(sessions.iter().all(|s| s["namespace"] == "ns-b"));

    let (status, body) = get_json(&client, &hub, "/api/v1/sessions", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200);
    let ids: Vec<&str> = body["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["id"].as_str().unwrap())
        .collect();
    assert!(
        ids.contains(&"sess-a-1") && ids.contains(&"sess-b-1"),
        "admin list: {body}"
    );

    // --- cross-namespace REST access is 404 session_not_found ---
    let a1 = "sess-a-1";
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}"),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    let (status, body) = patch_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}"),
        json!({"title": "hacked"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    for path in [
        format!("/api/v1/sessions/{a1}/events"),
        format!("/api/v1/sessions/{a1}/messages"),
        format!("/api/v1/sessions/{a1}/snapshot"),
        format!("/api/v1/sessions/{a1}/snapshot?limit=10"),
    ] {
        let (status, body) = get_json(&client, &hub, &path, Some(&token_b)).await;
        assert_eq!(status, 404, "B GET {path}: {body}");
        assert_eq!(body["error"]["code"], "session_not_found", "path {path}");
    }

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}/prompt"),
        json!({"prompt": "hack"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}/cancel"),
        json!({}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}/permissions/req-1"),
        json!({"optionId": "allow"}),
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "session_not_found");

    // SSE cross-namespace: 404 JSON, both ?token= and Authorization header.
    let resp = client
        .get(hub.url(&format!(
            "/api/v1/sessions/{a1}/events/stream?token={token_b}"
        )))
        .send()
        .await
        .expect("SSE query request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 404, "B SSE query: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");
    let resp = client
        .get(hub.url(&format!("/api/v1/sessions/{a1}/events/stream")))
        .bearer_auth(&token_b)
        .send()
        .await
        .expect("SSE bearer request");
    let (status, body) = json_response(resp).await;
    assert_eq!(status, 404, "B SSE bearer: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    // Admin can read any namespace.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin GET A session: {body}");
    assert_eq!(body["session"]["namespace"], "ns-a");
    for path in [
        format!("/api/v1/sessions/{a1}/events"),
        format!("/api/v1/sessions/{a1}/messages"),
        format!("/api/v1/sessions/{a1}/snapshot"),
    ] {
        let (status, body) = get_json(&client, &hub, &path, Some(CLIENT_TOKEN)).await;
        assert_eq!(status, 200, "admin GET {path}: {body}");
    }

    // Owner access still works and the cross-namespace PATCH changed nothing.
    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}"),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200);
    assert!(
        body["session"]["title"].is_null(),
        "title must be untouched: {body}"
    );
    for path in [
        format!("/api/v1/sessions/{a1}/events"),
        format!("/api/v1/sessions/{a1}/messages"),
        format!("/api/v1/sessions/{a1}/snapshot"),
    ] {
        let (status, body) = get_json(&client, &hub, &path, Some(&token_a)).await;
        assert_eq!(status, 200, "owner GET {path}: {body}");
    }

    // --- WS: B subscribing to A's session gets hub.error session_not_found ---
    let mut ws_b = connect_ws(&hub.ws_url("/ws/v1/client"), Some(&token_b))
        .await
        .expect("connect client ws as B");
    send_json(
        &mut ws_b,
        &json!({
            "id": "sub-a",
            "method": "client.subscribe",
            "params": {"sessionId": a1}
        }),
    )
    .await;
    let err = recv_until_method(&mut ws_b, "hub.error", WAIT)
        .await
        .expect("hub.error for cross-namespace subscribe");
    assert_eq!(err["params"]["code"], "session_not_found");
    assert_eq!(err["params"]["sessionId"], a1);

    // Runner emits an event for A's session; B must not receive it.
    send_json(
        &mut runner_a,
        &event_frame("ev-a-1", vec![delta_event("ev-a-1", a1, "hello a")]),
    )
    .await;
    let resp = recv_response(&mut runner_a, "ev-a-1", WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "event append failed: {resp}");
    assert!(
        recv_json(&mut ws_b, Duration::from_millis(300))
            .await
            .is_none(),
        "B must not receive events for A's session"
    );
    // Connection is alive and no hub.event was queued.
    send_json(&mut ws_b, &json!({"id": "ping-b", "method": "client.ping"})).await;
    let pong = recv_until_method(&mut ws_b, "hub.pong", WAIT)
        .await
        .expect("hub.pong");
    assert_eq!(pong["method"], "hub.pong");

    // B can subscribe to its own namespace and receives its own events.
    send_json(
        &mut ws_b,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": "sess-b-1"}
        }),
    )
    .await;
    let sub = recv_until_method(&mut ws_b, "hub.subscribed", WAIT)
        .await
        .expect("hub.subscribed for B's own session");
    assert_eq!(sub["params"]["sessionId"], "sess-b-1");
    send_json(
        &mut runner_b,
        &event_frame("ev-b-1", vec![delta_event("ev-b-1", "sess-b-1", "hello b")]),
    )
    .await;
    let resp = recv_response(&mut runner_b, "ev-b-1", WAIT)
        .await
        .expect("runner.event response for B");
    assert!(resp.get("error").is_none(), "event append failed: {resp}");
    let ev = recv_until_method(&mut ws_b, "hub.event", WAIT)
        .await
        .expect("hub.event for B's own session");
    assert_eq!(ev["params"]["sessionId"], "sess-b-1");

    // Static admin WS can subscribe to A's session.
    let mut ws_admin = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("connect client ws as admin");
    send_json(
        &mut ws_admin,
        &json!({
            "method": "client.subscribe",
            "params": {"sessionId": a1}
        }),
    )
    .await;
    let sub = recv_until_method(&mut ws_admin, "hub.subscribed", WAIT)
        .await
        .expect("admin hub.subscribed for A's session");
    assert_eq!(sub["params"]["sessionId"], a1);

    // --- WS prompt/cancel cross-namespace -> session_not_found ---
    send_json(
        &mut ws_b,
        &json!({
            "id": "prompt-cross",
            "method": "client.prompt",
            "params": {"sessionId": a1, "prompt": "hack"}
        }),
    )
    .await;
    let resp = recv_response(&mut ws_b, "prompt-cross", WAIT)
        .await
        .expect("client.prompt error response");
    assert_eq!(resp["error"]["code"], "session_not_found");

    send_json(
        &mut ws_b,
        &json!({
            "id": "cancel-cross",
            "method": "client.cancel",
            "params": {"sessionId": a1}
        }),
    )
    .await;
    let resp = recv_response(&mut ws_b, "cancel-cross", WAIT)
        .await
        .expect("client.cancel error response");
    assert_eq!(resp["error"]["code"], "session_not_found");
    drop(ws_b);

    // --- Owner prompt works on its own session ---
    let (status, body) = post_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}/prompt"),
        json!({"prompt": "hello from alice", "clientMessageId": "cm-a-1"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 202, "A prompts own session: {body}");
    assert_eq!(body["state"], "dispatched");
    let prompt = recv_until_method(&mut runner_a, "hub.command.prompt", WAIT)
        .await
        .expect("runner_a receives hub.command.prompt");
    assert_eq!(prompt["params"]["sessionId"], a1);

    let (status, body) = get_json(
        &client,
        &hub,
        &format!("/api/v1/sessions/{a1}/messages"),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200);
    assert!(
        body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["localId"] == "cm-a-1"),
        "user message projection: {body}"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 4. M-02: atomic bootstrap / namespace pinning / concurrent anonymous register
// ---------------------------------------------------------------------------

#[tokio::test]
async fn anonymous_first_register_is_atomic_under_concurrency() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping anonymous_first_register_is_atomic_under_concurrency: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Two anonymous first-user registrations at the same time.
    let (ra, rb) = tokio::join!(
        register_user(&client, &hub, "race-a", "password123", None, None),
        register_user(&client, &hub, "race-b", "password123", None, None),
    );
    let mut statuses = vec![ra.0, rb.0];
    statuses.sort_unstable();
    assert_eq!(
        statuses,
        vec![201, 403],
        "exactly one anonymous bootstrap may succeed: a={:?} b={:?}",
        ra,
        rb
    );
    let created = if ra.0 == 201 { &ra } else { &rb };
    assert_eq!(created.1["user"]["namespace"], "default");
    let forbidden = if ra.0 == 403 { &ra } else { &rb };
    assert_eq!(forbidden.1["error"]["code"], "forbidden");
    assert_eq!(
        db.store.count_users().await.unwrap(),
        1,
        "only the winning user is persisted"
    );

    // Subsequent anonymous registration is always 403.
    let (status, body) = register_user(&client, &hub, "race-c", "password123", None, None).await;
    assert_eq!(status, 403);
    assert_eq!(body["error"]["code"], "forbidden");
    assert_eq!(db.store.count_users().await.unwrap(), 1);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn register_namespace_rules_anonymous_default_and_admin_validation() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping register_namespace_rules_anonymous_default_and_admin_validation: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // The anonymous first user lands in "default" even if "default" is passed
    // explicitly.
    let (status, body) = register_user(
        &client,
        &hub,
        "founder",
        "password123",
        Some("default"),
        None,
    )
    .await;
    assert_eq!(status, 201, "founder: {body}");
    assert_eq!(body["user"]["namespace"], "default");

    // Admin-token registrations validate namespace format.
    let too_long = "n".repeat(65);
    for bad in ["bad space", "bad/slash", "中文", "a@b", too_long.as_str()] {
        let (status, body) = register_user(
            &client,
            &hub,
            "u-bad",
            "password123",
            Some(bad),
            Some(CLIENT_TOKEN),
        )
        .await;
        assert_eq!(status, 400, "namespace {bad:?}: {body}");
        assert_eq!(body["error"]["code"], "invalid_namespace");
    }
    let (status, body) = register_user(
        &client,
        &hub,
        "u-good",
        "password123",
        Some("ns_ok.1-2"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "valid namespace: {body}");
    assert_eq!(body["user"]["namespace"], "ns_ok.1-2");

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 5. M-01: auth rate limiting + unknown-user dummy Argon2 timing
// ---------------------------------------------------------------------------

#[tokio::test]
async fn login_and_register_rate_limited_per_username() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping login_and_register_rate_limited_per_username: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.auth_rate_limit_max = 3;
    config.auth_rate_limit_window_ms = 300_000;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with low rate limit");
    let client = Client::new();
    register_user(
        &client,
        &hub,
        "alice",
        "password123",
        Some("ns-a"),
        Some(CLIENT_TOKEN),
    )
    .await;
    register_user(
        &client,
        &hub,
        "bob",
        "password123",
        Some("ns-b"),
        Some(CLIENT_TOKEN),
    )
    .await;

    // Attempt 1: wrong password (failure counts) -> 401.
    let (status, body) = login_user(&client, &hub, "alice", "wrong-password").await;
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "invalid_credentials");
    // Attempt 2: correct password (success counts too) -> 200.
    let (status, body) = login_user(&client, &hub, "alice", "password123").await;
    assert_eq!(status, 200, "login 2: {body}");
    // Attempt 3: wrong password -> 401.
    let (status, body) = login_user(&client, &hub, "alice", "wrong-again").await;
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "invalid_credentials");

    // Attempt 4 (even with the correct password) -> 429 + Retry-After.
    let resp = client
        .post(hub.url("/api/v1/auth/login"))
        .json(&json!({"username": "alice", "password": "password123"}))
        .send()
        .await
        .expect("4th login request");
    assert_eq!(resp.status().as_u16(), 429);
    assert!(
        resp.headers().get("retry-after").is_some(),
        "429 should carry Retry-After"
    );
    let body: Value = resp.json().await.expect("429 JSON");
    assert_eq!(body["error"]["code"], "too_many_requests");

    // A different username has its own bucket (not blocked).
    let (status, _) = login_user(&client, &hub, "bob", "wrong-password").await;
    assert_eq!(status, 401);
    let (status, body) = login_user(&client, &hub, "bob", "password123").await;
    assert_eq!(status, 200, "bob unaffected: {body}");

    // Register endpoint is rate limited per username too (failures count).
    for _ in 0..3 {
        let (status, body) =
            register_user(&client, &hub, "dave", "short", None, Some(CLIENT_TOKEN)).await;
        assert_eq!(status, 400, "invalid password still counts: {body}");
        assert_eq!(body["error"]["code"], "invalid_password");
    }
    let (status, body) = register_user(
        &client,
        &hub,
        "dave",
        "password123",
        None,
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 429, "4th register attempt: {body}");
    assert_eq!(body["error"]["code"], "too_many_requests");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn unknown_login_user_runs_dummy_argon2() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping unknown_login_user_runs_dummy_argon2: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    register_user(
        &client,
        &hub,
        "alice",
        "password123",
        Some("ns-a"),
        Some(CLIENT_TOKEN),
    )
    .await;

    // Warm the lazily created dummy hash once.
    let (status, body) = login_user(&client, &hub, "ghost", "password123").await;
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "invalid_credentials");

    let started = Instant::now();
    let (status, body) = login_user(&client, &hub, "ghost", "password123").await;
    let unknown_elapsed = started.elapsed();
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "invalid_credentials");

    // Without the dummy verify an unknown lookup only hits MySQL (<1ms); with
    // it we pay a full Argon2 verification (~tens of ms).
    assert!(
        unknown_elapsed >= Duration::from_millis(5),
        "unknown-user login must spend Argon2 time, took {unknown_elapsed:?}"
    );

    let started = Instant::now();
    let (status, body) = login_user(&client, &hub, "alice", "wrong-password").await;
    let wrong_elapsed = started.elapsed();
    assert_eq!(status, 401);
    assert_eq!(body["error"]["code"], "invalid_credentials");
    assert!(
        wrong_elapsed >= Duration::from_millis(5),
        "wrong-password login runs Argon2, took {wrong_elapsed:?}"
    );

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// 6. M-03: session <-> machine namespace binding
// ---------------------------------------------------------------------------

#[tokio::test]
async fn session_machine_namespace_binding_enforced() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping session_machine_namespace_binding_enforced: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    register_user(
        &client,
        &hub,
        "alice",
        "password123",
        Some("ns-a"),
        Some(CLIENT_TOKEN),
    )
    .await;
    register_user(
        &client,
        &hub,
        "bob",
        "password123",
        Some("ns-b"),
        Some(CLIENT_TOKEN),
    )
    .await;
    let token_a = login_token(&client, &hub, "alice", "password123").await;
    let token_b = login_token(&client, &hub, "bob", "password123").await;

    // Alice (ns-a) pre-creates a session pointing at a not-yet-registered
    // machine id "m-future" (allowed: machines may register later).
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-future", "machineId": "m-future", "cwd": "/srv/a"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "alice creates future session: {body}");
    assert_eq!(body["session"]["namespace"], "ns-a");

    // Bob's runner registers the same machine id in namespace ns-b.
    let mut runner_future_ns_b = connect_runner_in_namespace(&hub, "m-future", "ns-b").await;

    // 1) Runner ns-b may not append events to Alice's ns-a session.
    send_json(
        &mut runner_future_ns_b,
        &event_frame(
            "ev-ns-mismatch",
            vec![delta_event("evt_ns_mismatch", "sess-future", "nope")],
        ),
    )
    .await;
    let err = recv_until_method(&mut runner_future_ns_b, "hub.error", WAIT)
        .await
        .expect("hub.error session_not_owned (namespace mismatch)");
    assert_eq!(err["params"]["code"], "session_not_owned");
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-future/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        body["events"].as_array().unwrap().len(),
        0,
        "namespace-mismatched event must not be persisted: {body}"
    );

    // 2) Commands for Alice's session must not route to the ns-b runner:
    //    prompt / cancel / permission / question all 409 runner_unavailable.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-future/prompt",
        json!({"prompt": "hi"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 409, "prompt across namespaces: {body}");
    assert_eq!(body["error"]["code"], "runner_unavailable");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-future/cancel",
        json!({}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 409, "cancel across namespaces: {body}");
    assert_eq!(body["error"]["code"], "runner_unavailable");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-future/permissions/perm-1",
        json!({"optionId": "allow"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 409, "permission across namespaces: {body}");
    assert_eq!(body["error"]["code"], "runner_unavailable");
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-future/questions/q-1",
        json!({"answers": {"choice": "A"}}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 409, "question across namespaces: {body}");
    assert_eq!(body["error"]["code"], "runner_unavailable");

    // 3) A session with no machine_id never accepts runner events, even from
    //    a runner in the matching namespace.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-nomachine"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "alice creates no-machine session: {body}");

    let mut runner_a = connect_runner_in_namespace(&hub, "m-a", "ns-a").await;
    send_json(
        &mut runner_a,
        &event_frame(
            "ev-none",
            vec![delta_event("evt_none", "sess-nomachine", "nope")],
        ),
    )
    .await;
    let err = recv_until_method(&mut runner_a, "hub.error", WAIT)
        .await
        .expect("hub.error session_not_owned (no machine)");
    assert_eq!(err["params"]["code"], "session_not_owned");
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-nomachine/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["events"].as_array().unwrap().len(), 0);

    // 4) Same machine id + matching namespace works: batch containing a
    //    non-owned session is rejected as a whole; the valid single-session
    //    batch is accepted and commands route normally.
    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions",
        json!({"sessionId": "sess-ok", "machineId": "m-a", "cwd": "/srv/a"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(status, 200, "alice creates m-a session: {body}");

    send_json(
        &mut runner_a,
        &event_frame(
            "ev-mixed",
            vec![
                delta_event("evt_ok_1", "sess-ok", "first"),
                delta_event("evt_none_2", "sess-nomachine", "bad"),
            ],
        ),
    )
    .await;
    let err = recv_until_method(&mut runner_a, "hub.error", WAIT)
        .await
        .expect("hub.error for mixed batch");
    assert_eq!(err["params"]["code"], "session_not_owned");
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-ok/events",
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        body["events"].as_array().unwrap().len(),
        0,
        "whole batch must be rejected before persisting"
    );

    send_json(
        &mut runner_a,
        &event_frame(
            "ev-ok",
            vec![delta_event("evt_ok_1", "sess-ok", "accepted")],
        ),
    )
    .await;
    let resp = recv_response(&mut runner_a, "ev-ok", WAIT)
        .await
        .expect("runner.event response");
    assert!(resp.get("error").is_none(), "event error: {resp}");
    assert_eq!(resp["result"]["accepted"], 1);

    let (status, body) = post_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-ok/prompt",
        json!({"prompt": "hello from alice", "cwd": "/etc"}),
        Some(&token_a),
    )
    .await;
    assert_eq!(
        status, 202,
        "prompt routes to matching-namespace runner: {body}"
    );
    assert_eq!(body["state"], "dispatched");
    let cmd = recv_until_method(&mut runner_a, "hub.command.prompt", WAIT)
        .await
        .expect("hub.command.prompt");
    assert_eq!(cmd["params"]["sessionId"], "sess-ok");
    // H-01: session cwd wins over the client-supplied "/etc".
    assert_eq!(cmd["params"]["cwd"], "/srv/a");

    // Bob (ns-b) sees Alice's sessions as nonexistent (404 not 403).
    let (status, body) = get_json(
        &client,
        &hub,
        "/api/v1/sessions/sess-future",
        Some(&token_b),
    )
    .await;
    assert_eq!(status, 404, "bob reading alice session: {body}");
    assert_eq!(body["error"]["code"], "session_not_found");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn login_cleans_expired_tokens_and_caps_tokens_per_user() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping login_cleans_expired_tokens_and_caps_tokens_per_user: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let mut config = test_config(None);
    config.auth_rate_limit_max = 100;
    config.auth_max_tokens_per_user = 3;
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with token cap");
    let client = Client::new();

    let (status, body) = register_user(
        &client,
        &hub,
        "alice",
        "password123",
        Some("ns-a"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 201, "register: {body}");
    let alice_id = body["user"]["id"].as_str().unwrap().to_string();

    // Seed an expired token row for alice; the next login must delete it.
    let expired = "e".repeat(64);
    db.store
        .create_auth_token(
            "user",
            &alice_id,
            Some("ns-a"),
            &sha256_hex(&expired),
            "client",
            Some(now_ms() - 1_000),
        )
        .await
        .expect("insert expired token");

    let mut tokens = Vec::new();
    for _ in 0..5 {
        let (status, body) = login_user(&client, &hub, "alice", "password123").await;
        assert_eq!(status, 200, "login: {body}");
        tokens.push(body["accessToken"].as_str().unwrap().to_string());
        // Distinct created_at millis so the newest-3 ordering is deterministic.
        tokio::time::sleep(Duration::from_millis(3)).await;
    }

    assert!(
        db.store
            .get_token_by_hash(&sha256_hex(&expired))
            .await
            .unwrap()
            .is_none(),
        "login must delete expired tokens"
    );
    let kept = db
        .store
        .list_tokens_for_subject("user", &alice_id)
        .await
        .unwrap();
    assert_eq!(kept.len(), 3, "per-user token cap keeps only the newest 3");

    for token in &tokens[..2] {
        let (status, body) = get_json(&client, &hub, "/api/v1/auth/me", Some(token)).await;
        assert_eq!(status, 401, "pruned oldest token must be rejected: {body}");
    }
    for token in &tokens[2..] {
        let (status, body) = get_json(&client, &hub, "/api/v1/auth/me", Some(token)).await;
        assert_eq!(status, 200, "newest token must stay valid: {body}");
    }

    hub.abort();
    db.cleanup().await;
}
