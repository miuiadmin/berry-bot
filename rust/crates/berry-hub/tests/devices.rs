//! Push device registration REST tests (`/api/v1/devices`).
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use common::*;
use reqwest::Client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

/// Seed a user directly in the store and issue them a bearer token.
async fn seed_user(db: &TempDb, namespace: &str, username: &str, token: &str) -> String {
    let user = db
        .store
        .create_user(namespace, username, "not-used-hash")
        .await
        .expect("create user");
    db.store
        .create_auth_token(
            "user",
            &user.id,
            Some(namespace),
            &sha256_hex(token),
            "client",
            None,
        )
        .await
        .expect("create user token");
    user.id
}

async fn json_response(resp: reqwest::Response) -> (u16, Value) {
    let status = resp.status().as_u16();
    if status == 204 {
        return (status, Value::Null);
    }
    let value = resp.json().await.expect("JSON response body");
    (status, value)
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

async fn get_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.get(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    json_response(req.send().await.expect("GET request")).await
}

async fn delete_json(client: &Client, hub: &Hub, path: &str, bearer: Option<&str>) -> (u16, Value) {
    let mut req = client.delete(hub.url(path));
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    json_response(req.send().await.expect("DELETE request")).await
}

#[tokio::test]
async fn devices_require_auth_and_validate_input() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping devices_require_auth_and_validate_input: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let user_id = seed_user(&db, "ns-a", "alice", "alice-token").await;
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // No credentials -> 401 on every endpoint.
    let body = json!({"platform": "ios", "pushToken": "tok"});
    let (status, value) = post_json(&client, &hub, "/api/v1/devices", body.clone(), None).await;
    assert_eq!(status, 401);
    assert_eq!(value["error"]["code"], "unauthorized");
    let (status, value) = get_json(&client, &hub, "/api/v1/devices", None).await;
    assert_eq!(status, 401);
    assert_eq!(value["error"]["code"], "unauthorized");
    let (status, _) = delete_json(&client, &hub, "/api/v1/devices/dev_x", None).await;
    assert_eq!(status, 401);
    let (status, _) = post_json(&client, &hub, "/api/v1/devices", body, Some("bogus")).await;
    assert_eq!(status, 401);

    // Validation errors (400 invalid_device or invalid_request for malformed JSON).
    let token = Some("alice-token");
    for (body, expected_code) in [
        (
            json!({"platform": "", "pushToken": "tok"}),
            "invalid_device",
        ),
        (
            json!({"platform": "   ", "pushToken": "tok"}),
            "invalid_device",
        ),
        (
            json!({"platform": "p".repeat(33), "pushToken": "tok"}),
            "invalid_device",
        ),
        (
            json!({"platform": "ios", "pushToken": ""}),
            "invalid_device",
        ),
        (
            json!({"platform": "ios", "pushToken": "x".repeat(513)}),
            "invalid_device",
        ),
        (
            json!({"platform": "ios", "pushToken": "tok", "deviceId": "d".repeat(129)}),
            "invalid_device",
        ),
        (json!({"platform": "ios"}), "invalid_request"),
        (json!({"pushToken": "tok"}), "invalid_request"),
    ] {
        let (status, value) = post_json(&client, &hub, "/api/v1/devices", body, token).await;
        assert_eq!(status, 400, "body validation: {value}");
        assert_eq!(
            value["error"]["code"], expected_code,
            "body validation: {value}"
        );
    }
    assert!(
        db.store.list_devices(None).await.unwrap().is_empty(),
        "rejected requests must not insert rows"
    );

    // Boundary lengths are accepted: 32 / 512 / 128 characters.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({
            "platform": "p".repeat(32),
            "pushToken": "x".repeat(512),
            "deviceId": "d".repeat(128),
        }),
        token,
    )
    .await;
    assert_eq!(status, 200, "boundary lengths: {value}");
    let dev = &value["device"];
    assert_eq!(dev["platform"].as_str().unwrap().chars().count(), 32);
    assert_eq!(dev["pushToken"].as_str().unwrap().chars().count(), 512);
    assert_eq!(dev["deviceId"].as_str().unwrap().chars().count(), 128);
    assert_eq!(dev["userId"], user_id);

    // A malformed JSON payload is 400 invalid_request.
    let resp = client
        .post(hub.url("/api/v1/devices"))
        .bearer_auth("alice-token")
        .header("content-type", "application/json")
        .body("{not-json")
        .send()
        .await
        .expect("malformed POST");
    let (status, value) = json_response(resp).await;
    assert_eq!(status, 400);
    assert_eq!(value["error"]["code"], "invalid_request");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn user_devices_crud_is_isolated_and_idempotent() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping user_devices_crud_is_isolated_and_idempotent: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let alice_id = seed_user(&db, "ns-a", "alice", "alice-token").await;
    let bob_id = seed_user(&db, "ns-b", "bob", "bob-token").await;
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // A registers a device; response is 200 {device: DeviceDto}.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "ios", "pushToken": "apns-a-1", "deviceId": "alice-phone"}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 200, "A register: {value}");
    let device_a1 = value["device"].clone();
    let a1_id = device_a1["id"].as_str().expect("device id").to_string();
    assert!(a1_id.starts_with("dev_"));
    assert_eq!(device_a1["userId"], alice_id);
    assert_eq!(device_a1["platform"], "ios");
    assert_eq!(device_a1["pushToken"], "apns-a-1");
    assert_eq!(device_a1["deviceId"], "alice-phone");
    assert!(device_a1["createdAt"].as_i64().unwrap_or(0) > 0);
    assert!(device_a1["updatedAt"].as_i64().is_some());

    // Same token registers idempotently: same id, updated deviceId, no new row.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "ios", "pushToken": "apns-a-1", "deviceId": "alice-phone-2"}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 200, "A re-register: {value}");
    assert_eq!(value["device"]["id"], a1_id);
    assert_eq!(value["device"]["deviceId"], "alice-phone-2");
    assert_eq!(value["device"]["userId"], alice_id);

    // deviceId is optional.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "android", "pushToken": "fcm-a-2"}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 200, "A register without deviceId: {value}");
    let a2_id = value["device"]["id"].as_str().unwrap().to_string();
    assert!(value["device"]["deviceId"].is_null());
    assert_eq!(value["device"]["userId"], alice_id);

    // A sees exactly its two devices.
    let (status, value) = get_json(&client, &hub, "/api/v1/devices", Some("alice-token")).await;
    assert_eq!(status, 200, "A list: {value}");
    let devices = value["devices"].as_array().expect("devices array");
    assert_eq!(devices.len(), 2, "A list: {value}");
    let mut ids: Vec<&str> = devices.iter().map(|d| d["id"].as_str().unwrap()).collect();
    ids.sort_unstable();
    let mut expected = vec![a1_id.as_str(), a2_id.as_str()];
    expected.sort_unstable();
    assert_eq!(ids, expected);
    assert!(devices.iter().all(|d| d["userId"] == alice_id));

    // B registers its own device and only sees that one.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "ios", "pushToken": "apns-b-1"}),
        Some("bob-token"),
    )
    .await;
    assert_eq!(status, 200, "B register: {value}");
    let b1_id = value["device"]["id"].as_str().unwrap().to_string();
    assert_eq!(value["device"]["userId"], bob_id);

    let (status, value) = get_json(&client, &hub, "/api/v1/devices", Some("bob-token")).await;
    assert_eq!(status, 200, "B list: {value}");
    let devices = value["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 1, "B list: {value}");
    assert_eq!(devices[0]["id"], b1_id);
    assert_eq!(devices[0]["userId"], bob_id);

    // Admin sees every device across users.
    let (status, value) = get_json(&client, &hub, "/api/v1/devices", Some(CLIENT_TOKEN)).await;
    assert_eq!(status, 200, "admin list: {value}");
    let devices = value["devices"].as_array().unwrap();
    let ids: Vec<&str> = devices.iter().map(|d| d["id"].as_str().unwrap()).collect();
    assert!(ids.contains(&a1_id.as_str()), "admin list: {value}");
    assert!(ids.contains(&a2_id.as_str()), "admin list: {value}");
    assert!(ids.contains(&b1_id.as_str()), "admin list: {value}");
    assert_eq!(devices.len(), 3);

    // B cannot delete A's device (404 device_not_found), A's row survives.
    let (status, value) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/devices/{a1_id}"),
        Some("bob-token"),
    )
    .await;
    assert_eq!(status, 404, "B deleting A's device: {value}");
    assert_eq!(value["error"]["code"], "device_not_found");
    let (status, value) = delete_json(
        &client,
        &hub,
        "/api/v1/devices/dev_missing",
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(value["error"]["code"], "device_not_found");
    if let Some(stored) = db.store.get_device(&a1_id).await.unwrap() {
        assert_eq!(stored.push_token, "apns-a-1");
    } else {
        panic!("A's device must survive B's DELETE");
    }

    // A deletes its own device -> 204; second delete -> 404.
    let (status, _) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/devices/{a1_id}"),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 204);
    let (status, value) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/devices/{a1_id}"),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(value["error"]["code"], "device_not_found");
    let (status, value) = get_json(&client, &hub, "/api/v1/devices", Some("alice-token")).await;
    assert_eq!(status, 200);
    let devices = value["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0]["id"], a2_id);

    // Admin can delete any user's device.
    let (status, _) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/devices/{b1_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 204);
    let (status, value) = get_json(&client, &hub, "/api/v1/devices", Some("bob-token")).await;
    assert_eq!(status, 200);
    assert!(value["devices"].as_array().unwrap().is_empty());

    // Admin-registered devices have userId: null and are invisible to users.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "web", "pushToken": "web-admin-1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin register: {value}");
    let admin_device_id = value["device"]["id"].as_str().unwrap().to_string();
    assert!(value["device"]["userId"].is_null());
    let (status, value) = get_json(&client, &hub, "/api/v1/devices", Some("alice-token")).await;
    assert_eq!(status, 200);
    let devices = value["devices"].as_array().unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0]["id"], a2_id);
    let (status, value) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/devices/{admin_device_id}"),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 404, "user deleting admin device: {value}");
    assert_eq!(value["error"]["code"], "device_not_found");
    let (status, _) = delete_json(
        &client,
        &hub,
        &format!("/api/v1/devices/{admin_device_id}"),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 204);

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn device_cannot_be_rebound_to_another_user() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping device_cannot_be_rebound_to_another_user: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let alice_id = seed_user(&db, "ns-a", "alice", "alice-token").await;
    let bob_id = seed_user(&db, "ns-b", "bob", "bob-token").await;
    let hub = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();

    // Alice registers a device.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "ios", "pushToken": "shared-token-1", "deviceId": "alice-phone"}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 200, "alice register: {value}");
    let device_id = value["device"]["id"].as_str().unwrap().to_string();
    assert_eq!(value["device"]["userId"], alice_id);

    // Bob re-registering the same push token is rejected (409), never rebound.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "ios", "pushToken": "shared-token-1", "deviceId": "bob-phone"}),
        Some("bob-token"),
    )
    .await;
    assert_eq!(status, 409, "bob rebind must conflict: {value}");
    assert_eq!(value["error"]["code"], "device_owned_by_other");

    let stored = db.store.get_device(&device_id).await.unwrap().unwrap();
    assert_eq!(stored.user_id.as_deref(), Some(alice_id.as_str()));
    assert_eq!(stored.device_id.as_deref(), Some("alice-phone"));
    let (_, listed) = get_json(&client, &hub, "/api/v1/devices", Some("bob-token")).await;
    assert!(listed["devices"].as_array().unwrap().is_empty());

    // Admin refresh (unowned caller) updates metadata but preserves Alice as owner.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "ios", "pushToken": "shared-token-1", "deviceId": "admin-refresh"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin refresh: {value}");
    assert_eq!(value["device"]["id"], device_id.as_str());
    assert_eq!(value["device"]["userId"], alice_id);
    assert_eq!(value["device"]["deviceId"], "admin-refresh");

    // An admin-registered unowned device can be claimed by a user once, then
    // is protected from other users.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "web", "pushToken": "unowned-token-1"}),
        Some(CLIENT_TOKEN),
    )
    .await;
    assert_eq!(status, 200, "admin register unowned: {value}");
    assert!(value["device"]["userId"].is_null());
    let unowned_id = value["device"]["id"].as_str().unwrap().to_string();

    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "web", "pushToken": "unowned-token-1", "deviceId": "alice-web"}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 200, "alice claims unowned: {value}");
    assert_eq!(value["device"]["id"], unowned_id.as_str());
    assert_eq!(value["device"]["userId"], alice_id);

    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "web", "pushToken": "unowned-token-1"}),
        Some("bob-token"),
    )
    .await;
    assert_eq!(status, 409, "claimed device rebound: {value}");
    assert_eq!(value["error"]["code"], "device_owned_by_other");
    let _ = bob_id;

    hub.abort();
    db.cleanup().await;
}

// ---------------------------------------------------------------------------
// Native push (`2.2-W2-04`): pushKey registration, namespace pinning and the
// relay transport end to end through the notice outbox.
// ---------------------------------------------------------------------------

fn notice_payload_json() -> String {
    json!({
        "noticeId": "ntc-np-1",
        "code": "permission.requested",
        "category": "alert",
        "topic": "permission",
        "severity": "warning",
        "lifecycle": "instant",
        "actor": "hub",
        "message": "Allow Bash?",
        "title": "Permission needed",
        "inTranscript": true,
        "countsAsUnread": true,
        "createdAt": 1,
        "updatedAt": 1,
        "links": {"requestId": "req-1"}
    })
    .to_string()
}

#[tokio::test]
async fn native_push_registers_push_key_pins_namespace_and_delivers_encrypted_envelope_via_relay() {
    use base64::Engine as _;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    let Some(db) = TempDb::new().await else {
        eprintln!("skipping native push test: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let alice_id = seed_user(&db, "ns-a", "alice", "alice-token").await;
    let bob_id = seed_user(&db, "ns-b", "bob", "bob-token").await;
    let _ = bob_id;

    // Mock relay: 200 for any token except `dead-tok` (410 unregistered).
    #[derive(Clone)]
    struct Relay(Arc<Mutex<Vec<Value>>>);
    let seen: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let relay_state = Relay(seen.clone());
    let router = axum::Router::new()
        .route(
            "/v1/push",
            axum::routing::post(
                |axum::extract::State(relay): axum::extract::State<Relay>,
                 axum::Json(body): axum::Json<Value>| async move {
                    let token = body["token"].as_str().unwrap_or_default().to_string();
                    relay.0.lock().unwrap().push(body);
                    if token == "dead-tok" {
                        (
                            axum::http::StatusCode::GONE,
                            axum::Json(json!({"ok": false, "code": "unregistered"})),
                        )
                    } else {
                        (axum::http::StatusCode::OK, axum::Json(json!({"ok": true})))
                    }
                },
            ),
        )
        .with_state(relay_state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay_addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let mut config = test_config(None);
    config.native_push.android_mode = "relay".to_string();
    config.native_push.relay_url = Some(format!("http://{relay_addr}"));
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = Client::new();

    // pushKey validation: not base64 / wrong length -> 400 invalid_device.
    for bad in ["not base64!!", "AAAA"] {
        let (status, value) = post_json(
            &client,
            &hub,
            "/api/v1/devices",
            json!({"platform": "android", "pushToken": "tok-bad", "pushKey": bad}),
            Some("alice-token"),
        )
        .await;
        assert_eq!(status, 400, "bad pushKey {bad}: {value}");
        assert_eq!(value["error"]["code"], "invalid_device");
    }
    // A user cannot register into another namespace.
    let push_key = base64::engine::general_purpose::STANDARD.encode([5u8; 32]);
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "android", "pushToken": "tok-foreign", "pushKey": push_key, "namespace": "ns-b"}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 403, "{value}");
    assert_eq!(value["error"]["code"], "namespace_forbidden");

    // Valid registration: user pinned to ns-a; push key stored, not echoed.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "android", "pushToken": "tok-live", "deviceId": "phone-1", "pushKey": push_key}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(value["device"]["userId"], alice_id);
    assert!(
        value["device"].get("pushKey").is_none(),
        "push key never echoed: {value}"
    );
    let stored = db
        .store
        .list_native_devices_for_namespace("ns-a")
        .await
        .expect("list native devices");
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0].push_token, "tok-live");
    assert_eq!(stored[0].push_key.as_deref(), Some(push_key.as_str()));
    assert!(
        db.store
            .list_native_devices_for_namespace("ns-b")
            .await
            .unwrap()
            .is_empty()
    );

    // A session in ns-a + a native_push outbox row: the planner worker
    // delivers the encrypted envelope through the relay.
    db.store
        .create_session(berry_store::NewSession {
            id: Some("sess-np".into()),
            namespace: Some("ns-a".into()),
            ..Default::default()
        })
        .await
        .expect("create session");
    let now = now_ms();
    db.store
        .enqueue_notice_outbox(
            "ntc-np-1",
            "ntc-np-1:native_push:",
            Some("sess-np"),
            "permission.requested",
            "native_push",
            "",
            Some(&notice_payload_json()),
            now,
        )
        .await
        .expect("enqueue native_push outbox");
    hub.state.notice_wake.notify_one();

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if !seen.lock().unwrap().is_empty() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "relay did not receive the push in time"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let body = seen.lock().unwrap()[0].clone();
    assert_eq!(body["platform"], "android");
    assert_eq!(body["token"], "tok-live");
    assert_eq!(body["priority"], 10);
    assert_eq!(body["collapseId"], "permission-request-sess-np");
    let envelope = body["envelope"].as_str().expect("envelope string");
    let plaintext = berry_hub::native_push::decrypt_envelope(&[5u8; 32], envelope)
        .expect("envelope decrypts with the device key");
    let payload: Value = serde_json::from_slice(&plaintext).expect("payload JSON");
    assert_eq!(payload["type"], "permission-request");
    assert_eq!(payload["sessionId"], "sess-np");
    assert_eq!(payload["requestId"], "req-1");
    assert_eq!(payload["contractVersion"], "1");
    assert!(payload.as_object().unwrap().values().all(Value::is_string));

    // The outbox row is marked sent and the delivery ledger recorded.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if db
            .store
            .notice_sink_delivered("ntc-np-1", "native_push")
            .await
            .expect("delivery query")
        {
            break;
        }
        assert!(Instant::now() < deadline, "delivery not recorded");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Dead token (relay 410): the device row is pruned, no failure retry.
    let (status, value) = post_json(
        &client,
        &hub,
        "/api/v1/devices",
        json!({"platform": "android", "pushToken": "dead-tok", "pushKey": push_key}),
        Some("alice-token"),
    )
    .await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(
        db.store
            .list_native_devices_for_namespace("ns-a")
            .await
            .unwrap()
            .len(),
        2
    );
    db.store
        .enqueue_notice_outbox(
            "ntc-np-2",
            "ntc-np-2:native_push:",
            Some("sess-np"),
            "permission.requested",
            "native_push",
            "",
            Some(&notice_payload_json().replace("ntc-np-1", "ntc-np-2")),
            now_ms(),
        )
        .await
        .expect("enqueue second outbox row");
    hub.state.notice_wake.notify_one();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let devices = db
            .store
            .list_native_devices_for_namespace("ns-a")
            .await
            .unwrap();
        if devices.len() == 1 {
            assert_eq!(devices[0].push_token, "tok-live");
            break;
        }
        assert!(Instant::now() < deadline, "dead token was not pruned");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    hub.abort();
    db.cleanup().await;
}
