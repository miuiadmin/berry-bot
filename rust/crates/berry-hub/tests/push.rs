//! Web Push end to end: a browser's subscription reaches the hub, a runner
//! event becomes a push the push service takes and the browser can read, a
//! page that is on screen is not pushed to while a hidden one is, and a
//! subscription the push service no longer knows is forgotten.
//!
//! A local fake push service takes the requests. Requires
//! `BERRY_TEST_MYSQL_URL`; skipped when unset.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State as AxumState;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use berry_hub::{NotifyConfig, PushConfig, TurnEndMode};
use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, ErrorRecord, PermissionOption, PermissionRequestRecord,
    RunnerEventBatch,
};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};
use web_push_native::jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair};
use web_push_native::p256::SecretKey;
use web_push_native::p256::elliptic_curve::Generate;

const WAIT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
struct CapturedPush {
    path: String,
    headers: HeaderMap,
    body: Vec<u8>,
}

#[derive(Clone, Default)]
struct FakeState {
    pushes: Arc<Mutex<Vec<CapturedPush>>>,
}

/// A push service: it takes every message, and answers 410 for the
/// subscription that is "gone".
async fn fake_push_service(
    AxumState(state): AxumState<FakeState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    assert_eq!(method, Method::POST, "a push is a POST");
    state
        .pushes
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push(CapturedPush {
            path: uri.path().to_string(),
            headers,
            body: body.to_vec(),
        });
    if uri.path().contains("gone") {
        StatusCode::GONE.into_response()
    } else {
        StatusCode::CREATED.into_response()
    }
}

struct FakePushService {
    base: String,
    state: FakeState,
    handle: tokio::task::JoinHandle<()>,
}

impl FakePushService {
    async fn start() -> Self {
        let state = FakeState::default();
        let app = Router::new()
            .fallback(fake_push_service)
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake push service");
        let addr = listener.local_addr().expect("fake push service addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            base: format!("http://{addr}"),
            state,
            handle,
        }
    }

    fn pushes(&self) -> Vec<CapturedPush> {
        self.state
            .pushes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    async fn wait_for_count(&self, expected: usize, timeout: Duration) -> Vec<CapturedPush> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let pushes = self.pushes();
            if pushes.len() >= expected {
                return pushes;
            }
            if tokio::time::Instant::now() >= deadline {
                panic!(
                    "expected at least {expected} push(es), got {}",
                    pushes.len()
                );
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// That no push arrives for a while.
    async fn assert_quiet(&self, expected: usize) {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(400);
        while tokio::time::Instant::now() < deadline {
            assert_eq!(
                self.pushes().len(),
                expected,
                "a push arrived that was not to be sent"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

impl Drop for FakePushService {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

/// What a browser holds for its own subscription.
struct Browser {
    secret: SecretKey,
    auth: [u8; 16],
    endpoint: String,
}

impl Browser {
    fn subscribe_to(service: &FakePushService, name: &str) -> Self {
        Self {
            secret: SecretKey::generate(),
            auth: [9u8; 16],
            endpoint: format!("{}/send/{name}", service.base),
        }
    }

    fn keys(&self) -> Value {
        json!({
            "p256dh": URL_SAFE_NO_PAD.encode(self.secret.public_key().to_sec1_bytes()),
            "auth": URL_SAFE_NO_PAD.encode(self.auth)
        })
    }

    /// The payload of a push sent to it, as the service worker reads it.
    fn read(&self, push: &CapturedPush) -> Value {
        let body = web_push_native::decrypt(push.body.clone(), &self.secret, &self.auth)
            .expect("the browser decrypts the push");
        serde_json::from_slice(&body).expect("the payload is JSON")
    }
}

async fn call(
    client: &Client,
    hub: &Hub,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> (u16, Value) {
    let mut req = client
        .request(method, hub.url(path))
        .bearer_auth(CLIENT_TOKEN);
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("request");
    let status = resp.status().as_u16();
    let text = resp.text().await.expect("body");
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, value)
}

fn event_frame(id: &str, events: Vec<BerryEvent>) -> Value {
    let params = serde_json::to_value(RunnerEventBatch { events }).expect("batch");
    json!({"id": id, "method": "runner.event", "params": params})
}

async fn send_events(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) {
    send_json(runner, &event_frame(id, events)).await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .unwrap_or_else(|| panic!("runner.event response for {id}"));
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
}

fn permission_event(session_id: &str) -> BerryEvent {
    BerryEvent::new(
        "evt-perm-1",
        session_id,
        Channel::State,
        BerryEventPayload::PermissionRequested {
            request: PermissionRequestRecord {
                request_id: "perm-1".into(),
                kind: Some("approval".into()),
                title: Some("Run shell command".into()),
                options: vec![PermissionOption {
                    option_id: "allow_once".into(),
                    name: "Allow once".into(),
                    kind: "allow_once".into(),
                    description: None,
                }],
                ..Default::default()
            },
        },
    )
}

fn turn_ended(session_id: &str, event_id: &str) -> BerryEvent {
    BerryEvent::new(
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
    )
}

fn error_event(session_id: &str) -> BerryEvent {
    BerryEvent::new(
        "evt-error-1",
        session_id,
        Channel::State,
        BerryEventPayload::ErrorOccurred {
            error: ErrorRecord {
                kind: "rate_limit".into(),
                message: "429 from the gateway".into(),
                ..Default::default()
            },
        },
    )
}

async fn set_page_visibility(ws: &mut Ws, id: &str, visible: bool) {
    send_json(
        ws,
        &json!({"id": id, "method": "client.visibility", "params": {"visible": visible}}),
    )
    .await;
    let resp = recv_response(ws, id, WAIT)
        .await
        .unwrap_or_else(|| panic!("client.visibility response for {id}"));
    assert_eq!(resp["result"]["ok"], true, "{resp}");
}

#[tokio::test]
async fn a_hidden_page_is_pushed_what_a_runner_event_calls_for_and_a_visible_one_is_not() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };

    // Without a VAPID key the hub states it sends no push.
    let plain = Hub::start(db.store.clone(), Some(RUNNER_TOKEN), Some(CLIENT_TOKEN)).await;
    let client = Client::new();
    let (status, body) = call(
        &client,
        &plain,
        reqwest::Method::GET,
        "/api/v1/push/key",
        None,
    )
    .await;
    assert_eq!(status, 404);
    assert_eq!(body["error"]["code"], "push_not_configured");
    plain.abort();

    let service = FakePushService::start().await;
    let hub_key = ES256KeyPair::generate();
    let mut config = test_config(None);
    config.push = PushConfig {
        private_key: Some(URL_SAFE_NO_PAD.encode(hub_key.to_bytes())),
        subject: Some("mailto:admin@example.com".into()),
    };
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with Web Push");
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::GET,
        "/api/v1/push/key",
        None,
    )
    .await;
    assert_eq!(status, 200);
    let public_key = body["publicKey"].as_str().expect("publicKey");
    assert_eq!(
        public_key,
        URL_SAFE_NO_PAD.encode(hub_key.public_key().public_key().to_bytes_uncompressed())
    );

    // A browser subscribes; keys the hub cannot use are refused.
    let browser = Browser::subscribe_to(&service, "one");
    let (status, _) = call(
        &client,
        &hub,
        reqwest::Method::PUT,
        "/api/v1/push/subscriptions",
        Some(json!({"endpoint": browser.endpoint, "keys": browser.keys()})),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::PUT,
        "/api/v1/push/subscriptions",
        Some(json!({
            "endpoint": format!("{}/send/bad", service.base),
            "keys": {"p256dh": "bm90IGEgcG9pbnQ", "auth": browser.keys()["auth"]}
        })),
    )
    .await;
    assert_eq!(status, 400);
    assert_eq!(body["error"]["code"], "invalid_push_subscription");
    // A caller without a token cannot subscribe.
    let status = client
        .put(hub.url("/api/v1/push/subscriptions"))
        .json(&json!({"endpoint": browser.endpoint, "keys": browser.keys()}))
        .send()
        .await
        .expect("unauthenticated subscribe")
        .status()
        .as_u16();
    assert_eq!(status, 401);

    // A permission request from a runner reaches the push service, encrypted
    // to the browser and signed by the hub.
    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "sessionId": "sess-push-1",
            "machineId": "m1",
            "agent": "claude",
            "metadata": {"name": "推送会话"}
        }))
        .send()
        .await
        .expect("create session");
    assert_eq!(made.status(), 200);
    let session_id = "sess-push-1";
    let mut runner = connect_runner(&hub, "m1").await;
    send_events(&mut runner, "e1", vec![permission_event(session_id)]).await;
    let pushes = service.wait_for_count(1, WAIT).await;
    let push = &pushes[0];
    assert_eq!(push.path, "/send/one");
    assert_eq!(push.headers["content-encoding"], "aes128gcm");
    assert_eq!(push.headers["ttl"], "86400");
    assert_eq!(push.headers["content-type"], "application/octet-stream");
    let authorization = push.headers["authorization"]
        .to_str()
        .expect("authorization header");
    assert!(
        authorization.ends_with(&format!("k={public_key}")),
        "the hub states the key the browser subscribed with: {authorization}"
    );
    let payload = browser.read(push);
    assert_eq!(payload["title"], "Permission requested");
    assert_eq!(payload["body"], "推送会话 · Run shell command");
    assert_eq!(payload["tag"], "permission-sess-push-1");
    assert_eq!(payload["data"]["type"], "permission-request");
    assert_eq!(payload["data"]["sessionId"], session_id);
    assert_eq!(payload["data"]["requestId"], "perm-1");
    assert_eq!(payload["data"]["url"], "/sessions/sess-push-1");

    // A page that is on screen is told by the event itself: no push for a
    // turn that ends, a hidden page gets one, and an error is pushed either way.
    let mut page = connect_ws(&hub.ws_url("/ws/v1/client"), Some(CLIENT_TOKEN))
        .await
        .expect("client ws");
    set_page_visibility(&mut page, "v1", true).await;
    send_events(
        &mut runner,
        "e2",
        vec![turn_ended(session_id, "evt-turn-1")],
    )
    .await;
    service.assert_quiet(1).await;

    send_events(&mut runner, "e3", vec![error_event(session_id)]).await;
    let pushes = service.wait_for_count(2, WAIT).await;
    let payload = browser.read(&pushes[1]);
    assert_eq!(payload["title"], "Rate limited");
    assert_eq!(payload["data"]["type"], "model-error");

    set_page_visibility(&mut page, "v2", false).await;
    send_events(
        &mut runner,
        "e4",
        vec![turn_ended(session_id, "evt-turn-2")],
    )
    .await;
    let pushes = service.wait_for_count(3, WAIT).await;
    let payload = browser.read(&pushes[2]);
    assert_eq!(payload["title"], "Ready for input");
    assert_eq!(payload["body"], "Claude is waiting in 推送会话");
    assert_eq!(payload["tag"], "ready-sess-push-1");
    assert_eq!(payload["data"]["type"], "ready");

    // A page that says nothing of itself and closes is not left as visible:
    // the connection's answer is gone with it.
    set_page_visibility(&mut page, "v3", true).await;
    drop(page);
    tokio::time::sleep(Duration::from_millis(200)).await;
    send_events(
        &mut runner,
        "e5",
        vec![turn_ended(session_id, "evt-turn-3")],
    )
    .await;
    service.wait_for_count(4, WAIT).await;

    // A subscription the push service no longer knows is forgotten: the test
    // push reports it gone, and the next one has one subscription fewer.
    let gone = Browser::subscribe_to(&service, "gone");
    let (status, _) = call(
        &client,
        &hub,
        reqwest::Method::PUT,
        "/api/v1/push/subscriptions",
        Some(json!({"endpoint": gone.endpoint, "keys": gone.keys()})),
    )
    .await;
    assert_eq!(status, 200);
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/push/test",
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["subscriptions"], 2);
    assert_eq!(body["sent"], 1, "{body}");
    // A 410 says the subscription is gone (it is removed); it is not a
    // failed delivery per PushSendResult's contract.
    assert_eq!(body["failed"], 0, "{body}");
    let pushes = service.wait_for_count(6, WAIT).await;
    // The two are sent at once: each is found by where it went.
    let to_browser = pushes
        .iter()
        .filter(|push| push.path == "/send/one")
        .nth(4)
        .expect("the fifth push to the browser");
    assert_eq!(browser.read(to_browser)["data"]["type"], "test");
    assert!(
        pushes.iter().any(|push| push.path == "/send/gone"),
        "the gone subscription was tried once"
    );
    let (_, body) = call(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/push/test",
        None,
    )
    .await;
    assert_eq!(body["subscriptions"], 1);
    service.wait_for_count(7, WAIT).await;

    // A browser that turns notifications off is forgotten by its endpoint.
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::DELETE,
        "/api/v1/push/subscriptions",
        Some(json!({"endpoint": browser.endpoint})),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["removed"], true);
    let (_, body) = call(
        &client,
        &hub,
        reqwest::Method::DELETE,
        "/api/v1/push/subscriptions",
        Some(json!({"endpoint": browser.endpoint})),
    )
    .await;
    assert_eq!(body["removed"], false);
    let (_, body) = call(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/push/test",
        None,
    )
    .await;
    assert_eq!(body["subscriptions"], 0);

    db.cleanup().await;
}

/// Against a real push service, from a machine that can reach it: a
/// subscription the browser gave (`BERRY_TEST_LIVE_SUBSCRIPTION_FILE`, the
/// JSON of `PushSubscription.toJSON()`) and the hub's own VAPID private key
/// it was subscribed with (`BERRY_TEST_VAPID_PRIVATE_KEY`). Run by hand.
#[tokio::test]
#[ignore]
async fn a_real_push_service_takes_the_hub_request() {
    let Ok(subscription) = std::fs::read_to_string(
        std::env::var("BERRY_TEST_LIVE_SUBSCRIPTION_FILE").expect("subscription file"),
    ) else {
        eprintln!("skipping: no subscription file");
        return;
    };
    let Ok(private_key) = std::env::var("BERRY_TEST_VAPID_PRIVATE_KEY") else {
        eprintln!("skipping: no VAPID private key");
        return;
    };
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let subscription: Value = serde_json::from_str(&subscription).expect("subscription json");
    let mut config = test_config(None);
    config.push = PushConfig {
        private_key: Some(private_key),
        subject: None,
    };
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with Web Push");
    let client = Client::new();
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::PUT,
        "/api/v1/push/subscriptions",
        Some(json!({
            "endpoint": subscription["endpoint"].as_str().expect("endpoint"),
            "keys": {
                "p256dh": subscription["keys"]["p256dh"].as_str().expect("p256dh"),
                "auth": subscription["keys"]["auth"].as_str().expect("auth")
            }
        })),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/push/test",
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["subscriptions"], 1, "{body}");
    assert_eq!(body["sent"], 1, "{body}");
    db.cleanup().await;
}

fn turn_failed(session_id: &str, event_id: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "failed".into(),
            stop_reason: None,
            num_turns: Some(1),
            duration_ms: Some(10),
            error: Some("the gateway answered 502".into()),

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    )
}

/// A hub with Web Push and ServerChan, the latter answering through the same
/// fake service (every path but `/send/*` is ServerChan's).
async fn hub_with_push_and_serverchan(
    db: &TempDb,
    service: &FakePushService,
    turn_end: TurnEndMode,
) -> Hub {
    let hub_key = ES256KeyPair::generate();
    let mut config = test_config(None);
    config.push = PushConfig {
        private_key: Some(URL_SAFE_NO_PAD.encode(hub_key.to_bytes())),
        subject: Some("mailto:admin@example.com".into()),
    };
    config.notify = NotifyConfig {
        serverchan_sendkey: Some("SCKEY".into()),
        serverchan_api_base: service.base.clone(),
        serverchan_daily_cap: 2,
        turn_end,
        ..NotifyConfig::default()
    };
    Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with Web Push and ServerChan")
}

async fn status_until(client: &Client, hub: &Hub, what: &str, expected: i64) -> Value {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let (status, body) = call(
            client,
            hub,
            reqwest::Method::GET,
            "/api/v1/notify/status",
            None,
        )
        .await;
        assert_eq!(status, 200, "{body}");
        if body.pointer(what).and_then(Value::as_i64) == Some(expected) {
            return body;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{what} never read {expected}: {body}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// A turn that did not complete is told of through every sink — Web Push
/// included, which costs no quota — under the one `turn_end` decision, and
/// `GET /api/v1/notify/status` says what each channel did, naming no key.
#[tokio::test]
async fn a_turn_that_did_not_complete_reaches_every_sink_and_the_status_says_so() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let service = FakePushService::start().await;
    let hub = hub_with_push_and_serverchan(&db, &service, TurnEndMode::Failed).await;
    let client = Client::new();
    let browser = Browser::subscribe_to(&service, "one");
    let (status, _) = call(
        &client,
        &hub,
        reqwest::Method::PUT,
        "/api/v1/push/subscriptions",
        Some(json!({"endpoint": browser.endpoint, "keys": browser.keys()})),
    )
    .await;
    assert_eq!(status, 200);

    // Before anything happened: what is configured, and nothing sent.
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::GET,
        "/api/v1/notify/status",
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["turnEnd"], "failed");
    assert_eq!(body["webhook"]["configured"], false);
    assert_eq!(body["telegram"]["configured"], false);
    assert_eq!(body["serverChan"]["configured"], true);
    assert_eq!(body["serverChan"]["dailyCap"], 2);
    assert_eq!(body["serverChan"]["takenToday"], 0);
    assert_eq!(body["serverChan"]["stoppedBy"], Value::Null);
    assert_eq!(body["webPush"]["enabled"], true);
    assert_eq!(body["webPush"]["subscriptions"], 1);
    assert_eq!(body["webPush"]["subscriptionsDelivered"], 0);
    assert_eq!(body["webPush"]["sent"], 0, "{body}");
    assert_eq!(body["webPush"]["lastKind"], Value::Null);
    assert!(
        !body.to_string().contains("SCKEY"),
        "no key is named: {body}"
    );
    // A request without a token is refused.
    let status = client
        .get(hub.url("/api/v1/notify/status"))
        .send()
        .await
        .expect("unauthenticated status")
        .status()
        .as_u16();
    assert_eq!(status, 401);

    // A failed turn: Web Push and ServerChan each take it.
    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "sessionId": "sess-turn-failed",
            "machineId": "m1",
            "agent": "claude",
            "metadata": {"name": "失败的会话"}
        }))
        .send()
        .await
        .expect("create session");
    assert_eq!(made.status(), 200);
    let mut runner = connect_runner(&hub, "m1").await;
    send_events(
        &mut runner,
        "f1",
        vec![turn_failed("sess-turn-failed", "evt-fail-1")],
    )
    .await;
    let pushes = service.wait_for_count(2, WAIT).await;
    let to_browser = pushes
        .iter()
        .find(|push| push.path == "/send/one")
        .expect("the push to the browser");
    let payload = browser.read(to_browser);
    assert_eq!(payload["title"], "Turn failed");
    assert_eq!(
        payload["body"],
        "Claude — 失败的会话\nthe gateway answered 502"
    );
    assert_eq!(payload["tag"], "turn-ended-sess-turn-failed");
    assert_eq!(payload["data"]["type"], "turn-ended");
    assert_eq!(payload["data"]["url"], "/sessions/sess-turn-failed");
    assert!(
        pushes.iter().any(|push| push.path == "/SCKEY.send"),
        "ServerChan was asked too"
    );

    // The status says what each did (the two sends finish on their own).
    status_until(&client, &hub, "/serverChan/taken", 1).await;
    let body = status_until(&client, &hub, "/webPush/subscriptionsDelivered", 1).await;
    assert_eq!(body["webPush"]["sent"], 1, "{body}");
    assert_eq!(body["webPush"]["failed"], 0);
    assert_eq!(body["webPush"]["lastKind"], "turn-ended");
    assert!(body["webPush"]["lastAt"].as_i64().is_some());
    assert!(body["webPush"]["lastSuccessAt"].as_i64().is_some());
    assert_eq!(body["serverChan"]["takenToday"], 1);
    assert_eq!(body["serverChan"]["last"], "taken");
    assert!(body["serverChan"]["lastAt"].as_i64().is_some());

    hub.abort();
    db.cleanup().await;
}

/// With `BERRY_NOTIFY_TURN_END=off` a turn that did not complete is told of
/// nowhere — Web Push included: the decision is one, for every sink.
#[tokio::test]
async fn a_turn_that_did_not_complete_is_told_of_nowhere_when_turn_end_is_off() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let service = FakePushService::start().await;
    let hub = hub_with_push_and_serverchan(&db, &service, TurnEndMode::Off).await;
    let client = Client::new();
    let browser = Browser::subscribe_to(&service, "one");
    let (status, _) = call(
        &client,
        &hub,
        reqwest::Method::PUT,
        "/api/v1/push/subscriptions",
        Some(json!({"endpoint": browser.endpoint, "keys": browser.keys()})),
    )
    .await;
    assert_eq!(status, 200);
    let (_, body) = call(
        &client,
        &hub,
        reqwest::Method::GET,
        "/api/v1/notify/status",
        None,
    )
    .await;
    assert_eq!(body["turnEnd"], "off");

    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "sessionId": "sess-turn-off",
            "machineId": "m1",
            "agent": "claude"
        }))
        .send()
        .await
        .expect("create session");
    assert_eq!(made.status(), 200);
    let mut runner = connect_runner(&hub, "m1").await;
    send_events(
        &mut runner,
        "o1",
        vec![turn_failed("sess-turn-off", "evt-off-1")],
    )
    .await;
    service.assert_quiet(0).await;

    hub.abort();
    db.cleanup().await;
}

fn turn_started(session_id: &str, event_id: &str, turn_id: &str) -> BerryEvent {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: None,
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    event.turn_id = Some(turn_id.into());
    event
}

fn turn_cancelled(session_id: &str, event_id: &str, turn_id: &str) -> BerryEvent {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "cancelled".into(),
            stop_reason: None,
            num_turns: Some(1),
            duration_ms: Some(10),
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    event.turn_id = Some(turn_id.into());
    event
}

async fn make_session(client: &Client, hub: &Hub, id: &str, name: &str) {
    let made = client
        .post(hub.url("/api/v1/sessions"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({
            "sessionId": id,
            "machineId": "m1",
            "agent": "claude",
            "metadata": {"name": name}
        }))
        .send()
        .await
        .expect("create session");
    assert_eq!(made.status(), 200);
}

/// A turn the client itself asked to stop — a cancel, what the old Web sends
/// when a message goes into a running turn — is told of nowhere: whoever
/// asked is in the session and knows. A turn that ends the same way without
/// such a request (a runner upgrade, a machine going away) is told of through
/// every sink, as before.
#[tokio::test]
async fn a_turn_the_client_itself_stopped_is_told_of_nowhere() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let service = FakePushService::start().await;
    let hub = hub_with_push_and_serverchan(&db, &service, TurnEndMode::Failed).await;
    let client = Client::new();
    let browser = Browser::subscribe_to(&service, "one");
    let (status, _) = call(
        &client,
        &hub,
        reqwest::Method::PUT,
        "/api/v1/push/subscriptions",
        Some(json!({"endpoint": browser.endpoint, "keys": browser.keys()})),
    )
    .await;
    assert_eq!(status, 200);
    make_session(&client, &hub, "sess-stopped", "插话的会话").await;
    let mut runner = connect_runner(&hub, "m1").await;

    // The turn runs, the client cancels it, the runner says it ended.
    send_events(
        &mut runner,
        "s1",
        vec![turn_started("sess-stopped", "evt-start-1", "turn_1")],
    )
    .await;
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/sessions/sess-stopped/cancel",
        Some(json!({})),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    send_events(
        &mut runner,
        "c1",
        vec![turn_cancelled("sess-stopped", "evt-cancel-1", "turn_1")],
    )
    .await;
    service.assert_quiet(0).await;
    let (_, body) = call(
        &client,
        &hub,
        reqwest::Method::GET,
        "/api/v1/notify/status",
        None,
    )
    .await;
    assert_eq!(body["webPush"]["sent"], 0, "{body}");
    assert_eq!(body["webPush"]["lastKind"], Value::Null, "{body}");
    assert_eq!(body["serverChan"]["taken"], 0, "{body}");
    assert_eq!(body["serverChan"]["held"], 0, "{body}");

    // The same ending with nobody having asked for it: told of everywhere.
    send_events(
        &mut runner,
        "s2",
        vec![turn_started("sess-stopped", "evt-start-2", "turn_2")],
    )
    .await;
    send_events(
        &mut runner,
        "c2",
        vec![turn_cancelled("sess-stopped", "evt-cancel-2", "turn_2")],
    )
    .await;
    let pushes = service.wait_for_count(2, WAIT).await;
    let to_browser = pushes
        .iter()
        .find(|push| push.path == "/send/one")
        .expect("the push to the browser");
    let payload = browser.read(to_browser);
    assert_eq!(payload["title"], "Turn cancelled");
    assert_eq!(payload["body"], "Claude — 插话的会话");
    assert!(
        pushes.iter().any(|push| push.path == "/SCKEY.send"),
        "ServerChan was asked too"
    );
    // The two sinks are told at once, each on its own: wait for both before
    // reading the one body that says both.
    status_until(&client, &hub, "/serverChan/taken", 1).await;
    let body = status_until(&client, &hub, "/webPush/sent", 1).await;
    assert_eq!(body["serverChan"]["taken"], 1, "{body}");

    // A cancel with no turn running covers nothing that starts later.
    let (status, body) = call(
        &client,
        &hub,
        reqwest::Method::POST,
        "/api/v1/sessions/sess-stopped/cancel",
        Some(json!({})),
    )
    .await;
    assert_eq!(status, 202, "{body}");
    send_events(
        &mut runner,
        "s3",
        vec![turn_started("sess-stopped", "evt-start-3", "turn_3")],
    )
    .await;
    send_events(
        &mut runner,
        "c3",
        vec![turn_cancelled("sess-stopped", "evt-cancel-3", "turn_3")],
    )
    .await;
    let pushes = service.wait_for_count(4, WAIT).await;
    assert_eq!(
        pushes
            .iter()
            .filter(|push| push.path == "/send/one")
            .count(),
        2,
        "the third turn's ending was pushed too"
    );

    hub.abort();
    db.cleanup().await;
}

/// The hub's ServerChan cap holds across a restart: the day's count is
/// written down with every change and read back before the next process can
/// send anything — a restart used to hand the hub its cap a second time.
#[tokio::test]
async fn the_days_serverchan_count_survives_a_hub_restart() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skipping: BERRY_TEST_MYSQL_URL is not set");
        return;
    };
    let service = FakePushService::start().await;
    let client = Client::new();
    let hub = hub_with_push_and_serverchan(&db, &service, TurnEndMode::Failed).await;
    make_session(&client, &hub, "sess-restart", "重启的会话").await;
    let mut runner = connect_runner(&hub, "m1").await;
    send_events(
        &mut runner,
        "r1",
        vec![turn_failed("sess-restart", "evt-restart-1")],
    )
    .await;
    send_events(
        &mut runner,
        "r2",
        vec![turn_failed("sess-restart", "evt-restart-2")],
    )
    .await;
    status_until(&client, &hub, "/serverChan/taken", 2).await;
    // … and the count is written down.
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let row = db
            .store
            .get_hub_setting(berry_hub::notify::SERVERCHAN_BUDGET_SETTING_KEY)
            .await
            .expect("read the written-down count");
        let written = row.and_then(|row| {
            serde_json::from_value::<berry_hub::notify::BudgetState>(row.value).ok()
        });
        if written.is_some_and(|written| written.taken == 2) {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the day's count was never written down"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    hub.abort();

    // The next hub process, the same database: today's cap is spent already.
    let hub = hub_with_push_and_serverchan(&db, &service, TurnEndMode::Failed).await;
    let (_, body) = call(
        &client,
        &hub,
        reqwest::Method::GET,
        "/api/v1/notify/status",
        None,
    )
    .await;
    assert_eq!(body["serverChan"]["takenToday"], 2, "{body}");
    assert_eq!(body["serverChan"]["stoppedBy"], "cap", "{body}");
    let mut runner = connect_runner(&hub, "m1").await;
    send_events(
        &mut runner,
        "r3",
        vec![turn_failed("sess-restart", "evt-restart-3")],
    )
    .await;
    let body = status_until(&client, &hub, "/serverChan/held", 1).await;
    assert_eq!(body["serverChan"]["takenToday"], 2, "{body}");
    assert_eq!(body["serverChan"]["last"], "held", "{body}");
    assert_eq!(
        service
            .pushes()
            .iter()
            .filter(|push| push.path == "/SCKEY.send")
            .count(),
        2,
        "ServerChan was asked twice in the day, not a third time"
    );

    hub.abort();
    db.cleanup().await;
}
