//! SSE automatic reconnect tests (M3 B9d): against a small axum SSE fake hub
//! that closes the stream after seq 2, verifies the client reconnects with
//! `after=1:2` + `Last-Event-ID: 1:2`, applies seq 3 exactly once (no
//! duplicates/gaps), stops on `snapshot-required`, and stops cleanly on
//! `disconnect_sse` / `shutdown`.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use berry_client_kernel::*;
use berry_protocol::EventCursor;
use futures_util::StreamExt;
use serde_json::{Value, json};

#[derive(Debug, Clone)]
struct RecordedSseRequest {
    uri: String,
    last_event_id: Option<String>,
}

#[derive(Default)]
struct SseHubState {
    requests: Mutex<Vec<RecordedSseRequest>>,
}

fn event_frame_with_payload(session: &str, event_id: &str, seq: i64, payload: Value) -> SseEvent {
    let event = json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": 1,
        "seq": seq,
        "timestamp": 1_000 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "origin": "live",
        "payload": payload
    });
    SseEvent::default()
        .event("berry-event")
        .id(format!("1:{seq}"))
        .data(event.to_string())
}

fn event_frame(session: &str, event_id: &str, seq: i64, offset: u64, delta: &str) -> SseEvent {
    event_frame_with_payload(
        session,
        event_id,
        seq,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": offset,
            "delta": delta
        }),
    )
}

fn snapshot_required_frame(session: &str, reason: &str) -> SseEvent {
    SseEvent::default()
        .event("snapshot-required")
        .id("1:0")
        .data(json!({"sessionId": session, "reason": reason}).to_string())
}

fn sse_response(
    stream: impl futures_util::Stream<Item = Result<SseEvent, Infallible>> + Send + 'static,
) -> Response {
    Sse::new(stream).into_response()
}

fn events_response(events: Vec<SseEvent>) -> Response {
    sse_response(futures_util::stream::iter(
        events.into_iter().map(Ok::<SseEvent, Infallible>),
    ))
}

async fn stream_events(
    State(state): State<Arc<SseHubState>>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    uri: axum::http::Uri,
) -> Response {
    let last_event_id = headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let after = query.get("after").cloned();
    state.requests.lock().unwrap().push(RecordedSseRequest {
        uri: uri.to_string(),
        last_event_id: last_event_id.clone(),
    });

    match after.as_deref().or(last_event_id.as_deref()) {
        // Resumed after a snapshot cursor: a self-contained notice event
        // (no stream offset dependency; the snapshot carried no stream state).
        Some("1:2") if id == "sess_snap" => events_response(vec![event_frame_with_payload(
            &id,
            "evt_snap_3",
            3,
            json!({"type": "notice", "severity": "info", "title": "resumed", "message": "seq 3"}),
        )]),
        // Second connection (resumed after the last applied cursor): emit
        // seq 3 and close the stream again.
        Some("1:2") => events_response(vec![event_frame(&id, "evt_3", 3, 11, "!")]),
        // Third connection: stay open with a keepalive comment, never closing
        // (so a well-behaved client does not reconnect again).
        Some("1:3") => {
            let keepalive = futures_util::stream::once(async {
                Ok::<SseEvent, Infallible>(SseEvent::default().comment("keepalive"))
            });
            sse_response(keepalive.chain(futures_util::stream::pending()))
        }
        // First connection for the snapshot session (no cursor): the hub
        // answers snapshot-required and closes.
        _ if id == "sess_snap" => {
            events_response(vec![snapshot_required_frame(&id, "cursor_out_of_range")])
        }
        // First connection: seq 1 + seq 2, then EOF.
        _ => events_response(vec![
            event_frame(&id, "evt_1", 1, 0, "hello"),
            event_frame(&id, "evt_2", 2, 5, " world"),
        ]),
    }
}

async fn spawn_sse_hub() -> (String, Arc<SseHubState>, tokio::task::JoinHandle<()>) {
    let state = Arc::new(SseHubState::default());
    let app = Router::new()
        .route("/api/v1/sessions/{id}/events/stream", get(stream_events))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake hub");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state, handle)
}

async fn wait_until<F, Fut>(label: &str, check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let mut check = check;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if check().await {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for: {label}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn config(base: &str) -> BerryClientConfig {
    BerryClientConfig::new(
        base.to_string(),
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    )
    .with_client_version("0.1.0-test")
    .with_reconnect_base_delay_ms(10)
}

#[tokio::test]
async fn berry_client_sse_reconnect_resumes_from_last_applied_cursor() {
    let (base, state, server) = spawn_sse_hub().await;
    let client = BerryClient::new(config(&base));

    client
        .connect_sse_with_reconnect("sess_sse", Some(EventCursor::new(1, 0)))
        .await
        .expect("connect_sse_with_reconnect");

    // First stream closes after seq 2; the client reconnects with after=1:2,
    // gets seq 3, then reconnects with after=1:3 and stays on the open stream.
    wait_until("seq 3 applied after automatic reconnect", || async {
        client
            .session_view("sess_sse")
            .await
            .map(|view| view.cursor == Some(EventCursor::new(1, 3)))
            .unwrap_or(false)
    })
    .await;

    let view = client.session_view("sess_sse").await.expect("session view");
    assert_eq!(view.epoch, 1);
    assert_eq!(view.last_seq, 3);
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].stream_id, "s1");
    assert_eq!(view.streams[0].text, "hello world!");
    assert!(!view.needs_resync);
    assert_eq!(view.messages.len(), 0, "deltas only, no settled message");

    let requests = state.requests.lock().unwrap().clone();
    assert!(requests.len() >= 2, "requests: {requests:?}");
    assert!(
        requests[0].uri.contains("after=1%3A0"),
        "first uri: {}",
        requests[0].uri
    );
    assert_eq!(requests[0].last_event_id.as_deref(), Some("1:0"));
    assert!(
        requests[1].uri.contains("after=1%3A2"),
        "reconnect must resume after the last applied cursor; uri: {}",
        requests[1].uri
    );
    assert_eq!(requests[1].last_event_id.as_deref(), Some("1:2"));

    // Third connection also resumes from the last applied cursor (1:3) and
    // stays open (no further reconnects while it is healthy).
    wait_until("third stream opened with after=1:3", || async {
        let requests = state.requests.lock().unwrap();
        requests.len() >= 3 && requests[2].uri.contains("after=1%3A3")
    })
    .await;
    assert_eq!(
        state.requests.lock().unwrap()[2].last_event_id.as_deref(),
        Some("1:3")
    );
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        state.requests.lock().unwrap().len(),
        3,
        "open stream with keepalives must not trigger more reconnects"
    );
    // Events were applied exactly once (no duplicates, no gaps).
    let view = client.session_view("sess_sse").await.unwrap();
    assert_eq!(view.cursor, Some(EventCursor::new(1, 3)));
    assert_eq!(view.last_seq, 3);
    assert_eq!(view.streams[0].text, "hello world!");

    // disconnect_sse stops the background task: the open stream is dropped
    // and no new requests are issued.
    client.disconnect_sse("sess_sse").await;
    let count = state.requests.lock().unwrap().len();
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(
        state.requests.lock().unwrap().len(),
        count,
        "disconnect_sse must stop reconnecting"
    );

    // shutdown is idempotent and also stops any remaining SSE task.
    client.shutdown().await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(state.requests.lock().unwrap().len(), count);

    server.abort();
}

#[tokio::test]
async fn berry_client_sse_reconnect_stops_on_snapshot_required() {
    let (base, state, server) = spawn_sse_hub().await;
    let client = BerryClient::new(config(&base));

    client
        .connect_sse_with_reconnect("sess_snap", None)
        .await
        .expect("connect_sse_with_reconnect");

    wait_until("snapshot-required applied", || async {
        client
            .session_view("sess_snap")
            .await
            .map(|view| view.needs_resync)
            .unwrap_or(false)
    })
    .await;

    let view = client.session_view("sess_snap").await.unwrap();
    assert!(view.needs_resync);
    assert_eq!(view.resync_reason.as_deref(), Some("cursor_out_of_range"));

    // Reconnecting with the stale cursor would just loop on snapshot-required;
    // the task must stop instead of reconnecting forever.
    tokio::time::sleep(Duration::from_millis(180)).await;
    assert_eq!(
        state.requests.lock().unwrap().len(),
        1,
        "snapshot-required stops the reconnect loop"
    );
    assert!(
        state.requests.lock().unwrap()[0].last_event_id.is_none(),
        "initial connection had no cursor"
    );

    // After a resync the caller can explicitly re-open the stream.
    let snapshot = SessionSnapshot {
        session_id: "sess_snap".to_string(),
        epoch: 1,
        cursor: Some(EventCursor::new(1, 2)),
        last_seq: 2,
        ..Default::default()
    };
    client.apply_snapshot(&snapshot).await;
    assert!(!client.session_view("sess_snap").await.unwrap().needs_resync);

    client
        .connect_sse_with_reconnect("sess_snap", None)
        .await
        .expect("re-open after resync");
    wait_until(
        "re-opened stream resumes after the snapshot cursor",
        || async { state.requests.lock().unwrap().len() >= 2 },
    )
    .await;
    {
        let requests = state.requests.lock().unwrap();
        assert!(
            requests[1].uri.contains("after=1%3A2"),
            "re-open must use the snapshot cursor; uri: {}",
            requests[1].uri
        );
    }
    wait_until("seq 3 applied on re-opened stream", || async {
        client
            .session_view("sess_snap")
            .await
            .map(|view| view.cursor == Some(EventCursor::new(1, 3)))
            .unwrap_or(false)
    })
    .await;
    let view = client.session_view("sess_snap").await.unwrap();
    assert!(!view.needs_resync);
    assert_eq!(view.notices.len(), 1);
    assert_eq!(view.notices[0].title.as_deref(), Some("resumed"));

    client.shutdown().await;
    server.abort();
}
