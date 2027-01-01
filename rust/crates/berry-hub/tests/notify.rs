//! Integration tests for outbound notifications triggered by runner events.
//!
//! A local fake HTTP sink captures webhook requests. Requires
//! `BERRY_TEST_MYSQL_URL`; skipped when unset.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State as AxumState;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use berry_hub::{NotifyConfig, TurnEndMode};
use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, PermissionOption, PermissionRequestRecord,
    RunnerEventBatch, StreamRef,
};
use common::*;
use reqwest::Client;
use serde_json::{Value, json};

const WAIT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
struct CapturedRequest {
    method: String,
    path: String,
    body: Vec<u8>,
}

impl CapturedRequest {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("captured body is JSON")
    }
}

#[derive(Clone)]
struct FakeState {
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
}

async fn fake_handler(
    AxumState(state): AxumState<FakeState>,
    method: Method,
    uri: Uri,
    _headers: HeaderMap,
    body: Bytes,
) -> Response {
    state
        .requests
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push(CapturedRequest {
            method: method.as_str().to_string(),
            path: uri.path().to_string(),
            body: body.to_vec(),
        });
    (StatusCode::OK, "ok").into_response()
}

struct FakeSink {
    base: String,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl FakeSink {
    async fn start() -> Self {
        let requests = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new().fallback(fake_handler).with_state(FakeState {
            requests: Arc::clone(&requests),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake webhook sink");
        let addr = listener.local_addr().expect("fake sink addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            base: format!("http://{addr}"),
            requests,
            handle,
        }
    }

    fn count(&self) -> usize {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    async fn wait_for_count(&self, expected: usize, timeout: Duration) -> Vec<CapturedRequest> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if self.count() >= expected {
                return self.requests();
            }
            if tokio::time::Instant::now() >= deadline {
                panic!(
                    "expected at least {expected} notification request(s), got {}",
                    self.count()
                );
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

impl Drop for FakeSink {
    fn drop(&mut self) {
        self.handle.abort();
    }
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

fn permission_event(event_id: &str, session_id: &str) -> BerryEvent {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::PermissionRequested {
            request: PermissionRequestRecord {
                request_id: "perm-1".into(),
                tool_call_id: Some("call-1".into()),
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
    );
    event.timestamp = 123;
    event
}

fn turn_ended_event(event_id: &str, session_id: &str, outcome: &str) -> BerryEvent {
    let mut event = BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: outcome.into(),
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
    event.turn_id = Some("turn-1".into());
    event
}

fn delta_event(event_id: &str, session_id: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: "hello".into(),
            revision: None,
        },
    )
}

async fn send_events(runner: &mut Ws, id: &str, events: Vec<BerryEvent>) -> Value {
    send_json(runner, &event_frame(id, events)).await;
    let resp = recv_response(runner, id, WAIT)
        .await
        .unwrap_or_else(|| panic!("runner.event response for {id}"));
    assert!(resp.get("error").is_none(), "runner.event error: {resp}");
    resp["result"].clone()
}

#[tokio::test]
async fn runner_event_notifies_webhook_once_per_event() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping runner_event_notifies_webhook_once_per_event: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    let fake = FakeSink::start().await;
    let mut config = test_config(None);
    config.notify = NotifyConfig {
        webhook_url: Some(format!("{}/hook", fake.base)),
        timeout_ms: 2000,
        turn_end: TurnEndMode::Failed,
        ..NotifyConfig::default()
    };
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub with notify webhook");
    let client = Client::new();
    let session = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-notify-1", "machineId": "m1", "agent": "claude"}),
    )
    .await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;

    // New permission.requested event -> one webhook notification.
    let event = permission_event("evt-perm-1", &session_id);
    let result = send_events(&mut runner, "e1", vec![event.clone()]).await;
    assert_eq!(result["accepted"], 1);
    assert_eq!(result["duplicates"], 0);

    let requests = fake.wait_for_count(1, WAIT).await;
    assert_eq!(requests.len(), 1);
    let req = &requests[0];
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/hook");
    let body = req.json();
    assert_eq!(body["kind"], "permission.requested");
    assert_eq!(body["eventId"], "evt-perm-1");
    assert_eq!(body["sessionId"], session_id);
    assert_eq!(body["title"], "Permission requested");
    assert_eq!(body["source"], "berry-hub");
    let text = body["text"].as_str().expect("text string");
    assert!(text.contains("call-1"), "text: {text}");
    assert!(text.contains("Run shell command"), "text: {text}");
    assert!(text.contains("Allow once"), "text: {text}");

    // Duplicate event id: deduplicated by the store, no second notification.
    let result = send_events(&mut runner, "e2", vec![event]).await;
    assert_eq!(result["accepted"], 0);
    assert_eq!(result["duplicates"], 1);
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(fake.count(), 1, "duplicate event must not notify again");

    // Non-notifiable payload (message.delta) accepted but silent.
    let result = send_events(
        &mut runner,
        "e3",
        vec![delta_event("evt-delta-1", &session_id)],
    )
    .await;
    assert_eq!(result["accepted"], 1);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(fake.count(), 1, "message.delta must not notify");

    // Default turn_end=failed: completed is silent...
    let result = send_events(
        &mut runner,
        "e4",
        vec![turn_ended_event("evt-turn-done", &session_id, "completed")],
    )
    .await;
    assert_eq!(result["accepted"], 1);
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(fake.count(), 1, "completed turn is silent by default");

    // ...but a failed turn notifies.
    let result = send_events(
        &mut runner,
        "e5",
        vec![turn_ended_event("evt-turn-fail", &session_id, "failed")],
    )
    .await;
    assert_eq!(result["accepted"], 1);
    let requests = fake.wait_for_count(2, WAIT).await;
    assert_eq!(requests.len(), 2);
    let body = requests[1].json();
    assert_eq!(body["kind"], "turn.ended");
    assert_eq!(body["eventId"], "evt-turn-fail");
    assert_eq!(body["sessionId"], session_id);
    assert_eq!(body["title"], "Turn failed");
    let text = body["text"].as_str().expect("text string");
    assert!(text.contains("outcome: failed"), "text: {text}");
    assert!(text.contains("turnId: turn-1"), "text: {text}");

    hub.abort();
    db.cleanup().await;
}

#[tokio::test]
async fn hub_without_notify_config_skips_notifier() {
    let Some(db) = TempDb::new().await else {
        eprintln!(
            "skipping hub_without_notify_config_skips_notifier: BERRY_TEST_MYSQL_URL is not set"
        );
        return;
    };
    // No sinks configured -> AppState.notifier is None; events still flow.
    let config = test_config(None);
    assert!(!config.notify.has_any_sink());
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub without notify");
    let client = Client::new();
    let session = create_session(
        &client,
        &hub,
        json!({"sessionId": "sess-notify-none", "machineId": "m1"}),
    )
    .await;
    let session_id = session["id"].as_str().unwrap().to_string();
    let mut runner = connect_runner(&hub, "m1").await;
    let result = send_events(
        &mut runner,
        "e1",
        vec![permission_event("evt-perm-none", &session_id)],
    )
    .await;
    assert_eq!(result["accepted"], 1);
    assert_eq!(result["duplicates"], 0);

    hub.abort();
    db.cleanup().await;
}

/// Host watchdog alerts use the hub's configured non-ServerChan sinks so a
/// spent ServerChan quota cannot silence unit/SLA failures.
#[tokio::test]
async fn host_alert_endpoint_delivers_through_hub_webhook() {
    let Some(db) = TempDb::new().await else {
        eprintln!("skip: BERRY_TEST_MYSQL_URL not set");
        return;
    };
    let fake = FakeSink::start().await;
    let mut config = test_config(None);
    config.notify = NotifyConfig {
        webhook_url: Some(format!("{}/hook", fake.base)),
        timeout_ms: 2000,
        ..NotifyConfig::default()
    };
    let hub = Hub::start_with_config(db.store.clone(), config)
        .await
        .expect("start hub");
    let client = Client::new();
    let refused = client
        .post(hub.url("/api/v1/notify/host-alert"))
        .json(&json!({"title": "Berry 中枢", "text": "SLA failed"}))
        .send()
        .await
        .expect("POST without auth");
    assert_eq!(refused.status(), 401);
    let resp = client
        .post(hub.url("/api/v1/notify/host-alert"))
        .bearer_auth(CLIENT_TOKEN)
        .json(&json!({"title": "Berry 中枢", "text": "SLA failed"}))
        .send()
        .await
        .expect("POST host-alert");
    assert_eq!(
        resp.status(),
        200,
        "{}",
        resp.text().await.unwrap_or_default()
    );
    let requests = fake.wait_for_count(1, WAIT).await;
    let body = requests[0].json();
    assert_eq!(body["kind"], "host.alert");
    assert_eq!(body["title"], "Berry 中枢");
    assert_eq!(body["text"], "SLA failed");
    hub.abort();
    db.cleanup().await;
}
