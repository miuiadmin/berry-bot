//! `hub.relay_open` (a real runner against a fake hub and a fake gateway):
//! a model call the hub hands over is made from this machine exactly as sent
//! — the gateway's key where the hub put it — and the gateway's answer is
//! carried back; a call the hub stops reading is dropped here too, and so
//! is every call when the hub connection goes; a gateway this machine cannot
//! reach is answered as that.

mod support;

use std::convert::Infallible;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use base64::Engine;
use berry_runner::RunnerConfig;
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

/// What the gateway answers: three events, then the end.
const EVENTS: [&str; 3] = [
    "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":\"hi\"}\n\n",
    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
];
const ANSWER: &str = concat!(
    "event: message_start\ndata: {\"type\":\"message_start\"}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":\"hi\"}\n\n",
    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
);

/// What the gateway was asked.
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    uri: String,
    api_key: Option<String>,
    version: Option<String>,
    body: String,
}

/// A gateway that streams its answer. `forever`, it never ends: for a call
/// the hub will stop reading.
#[derive(Clone)]
struct Gateway {
    seen: Arc<Mutex<Vec<Seen>>>,
    /// Whether a stream of its answer was dropped before its end.
    dropped: Arc<AtomicBool>,
    /// Whether its answer reached its end.
    finished: Arc<AtomicBool>,
    forever: bool,
}

/// Notes when the gateway's stream is dropped before its end.
struct StreamGuard {
    dropped: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
}

impl Drop for StreamGuard {
    fn drop(&mut self) {
        if !self.finished.load(Ordering::SeqCst) {
            self.dropped.store(true, Ordering::SeqCst);
        }
    }
}

async fn messages(
    State(gateway): State<Gateway>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    gateway.seen.lock().unwrap().push(Seen {
        method: method.to_string(),
        uri: uri.to_string(),
        api_key: headers
            .get("x-api-key")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
        version: headers
            .get("anthropic-version")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string),
        body: String::from_utf8_lossy(&body).to_string(),
    });
    let guard = StreamGuard {
        dropped: gateway.dropped.clone(),
        finished: gateway.finished.clone(),
    };
    let body: stream::BoxStream<'static, Result<Bytes, Infallible>> = if gateway.forever {
        stream::unfold(guard, |guard| async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            Some((Ok(Bytes::from_static(b"event: tick\n\n")), guard))
        })
        .boxed()
    } else {
        stream::iter(EVENTS.into_iter().enumerate())
            .then(|(index, event)| async move {
                if index > 0 {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
                Ok::<_, Infallible>(Bytes::from_static(event.as_bytes()))
            })
            .chain(stream::once(async move {
                guard.finished.store(true, Ordering::SeqCst);
                Ok(Bytes::new())
            }))
            .boxed()
    };
    Response::builder()
        .status(200)
        .header("content-type", "text/event-stream")
        .header("request-id", "req_gateway_1")
        .body(Body::from_stream(body))
        .unwrap()
}

/// The gateway's address, what it was asked, and whether a stream of its
/// answer was ever dropped before the end.
async fn spawn_gateway(forever: bool) -> (String, Arc<Mutex<Vec<Seen>>>, Arc<AtomicBool>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let dropped = Arc::new(AtomicBool::new(false));
    let gateway = Gateway {
        seen: seen.clone(),
        dropped: dropped.clone(),
        finished: Arc::new(AtomicBool::new(false)),
        forever,
    };
    let app = Router::new()
        .route("/v1/messages", axum::routing::any(messages))
        .with_state(gateway);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind gateway");
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://127.0.0.1:{}", addr.port()), seen, dropped)
}

/// A runner facing a fake hub on `listener`: its stop token, the socket it
/// opened, and what it said in its hello.
async fn start_runner(
    listener: &tokio::net::TcpListener,
) -> (CancellationToken, support::Ws, Value) {
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-relay".into(),
        agent_spec: format!("acp:{}", support::mock_agent_path()),
        heartbeat_ms: 1000,
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));
    let mut ws = support::accept_ws(listener).await;
    let hello = support::handshake(&mut ws).await;
    (shutdown, ws, hello)
}

fn open_frame(id: &str, call_id: &str, url: &str) -> Value {
    json!({
        "id": id,
        "method": "hub.relay_open",
        "params": {
            "callId": call_id,
            "method": "POST",
            "url": url,
            "headers": {
                "x-api-key": "the-gateway-key",
                "anthropic-version": "2023-06-01",
                "content-type": "application/json"
            },
            "body": "{\"model\":\"glm-5.4\",\"max_tokens\":16}"
        }
    })
}

/// The next frame of the call's answer, before `deadline` — passing over
/// what else the socket carries: heartbeats, and the word that the runner's
/// spool drained, which it says once the connection is up.
async fn answer_frame(
    ws: &mut support::Ws,
    deadline: tokio::time::Instant,
) -> berry_protocol::AnyFrame {
    loop {
        let until = deadline.min(tokio::time::Instant::now() + Duration::from_secs(5));
        let frame = tokio::time::timeout_at(until, support::next_frame(ws))
            .await
            .expect("the answer's next piece within 10s")
            .expect("the socket is open");
        match frame.method.as_deref() {
            Some("runner.heartbeat") | Some("runner.spool_drained") => {}
            _ => return frame,
        }
    }
}

/// Read one call's answer as the hub would: the head, then the bytes up to
/// the end.
async fn read_answer(ws: &mut support::Ws, request_id: &str) -> (Value, String) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut head = None;
    let mut text = String::new();
    loop {
        let frame = answer_frame(ws, deadline).await;
        match frame.method.as_deref() {
            Some("runner.relay_chunk") => {
                let params = frame.params.expect("chunk params");
                assert_eq!(params["callId"], "rc-1");
                let data = params["data"].as_str().expect("base64 bytes");
                text.push_str(
                    std::str::from_utf8(
                        &base64::engine::general_purpose::STANDARD
                            .decode(data)
                            .expect("the bytes decode"),
                    )
                    .unwrap(),
                );
            }
            Some("runner.relay_end") => {
                assert_eq!(frame.params.expect("end params")["callId"], "rc-1");
                break;
            }
            Some("runner.relay_failed") => panic!("the answer failed: {:?}", frame.params),
            None if frame.id.as_deref() == Some(request_id) => {
                head = Some(serde_json::to_value(&frame).expect("serialize"));
            }
            other => panic!("not part of the answer: {other:?}"),
        }
    }
    (head.expect("the gateway's head answers the request"), text)
}

/// Read until the first piece of the answer has come.
async fn read_first_piece(ws: &mut support::Ws, request_id: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = answer_frame(ws, deadline).await;
        match frame.method.as_deref() {
            Some("runner.relay_chunk") => return,
            None if frame.id.as_deref() == Some(request_id) => {}
            Some("runner.relay_end") | Some("runner.relay_failed") => {
                panic!("the answer ended before any byte: {frame:?}")
            }
            other => panic!("not part of the answer: {other:?}"),
        }
    }
}

/// Count the answer's pieces that come in the next `wait`.
async fn pieces_within(ws: &mut support::Ws, wait: Duration) -> usize {
    let deadline = tokio::time::Instant::now() + wait;
    let mut pieces = 0;
    while let Ok(Some(frame)) = tokio::time::timeout_at(deadline, support::next_frame(ws)).await {
        if frame.method.as_deref() == Some("runner.relay_chunk") {
            pieces += 1;
        }
    }
    pieces
}

async fn wait_dropped(dropped: &AtomicBool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !dropped.load(Ordering::SeqCst) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the gateway's stream was not dropped"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_call_handed_by_the_hub_is_made_here_and_its_answer_carried_back() {
    let (gateway, seen, dropped) = spawn_gateway(false).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, mut ws, hello) = start_runner(&listener).await;
    // In its hello the runner says it makes calls for the hub.
    assert_eq!(hello["relaysModelCalls"], true);

    support::send_value(
        &mut ws,
        &open_frame("r1", "rc-1", &format!("{gateway}/v1/messages?beta=true")),
    )
    .await;
    let (head, text) = read_answer(&mut ws, "r1").await;

    // The head as the gateway gave it, less what belongs to the hop.
    assert_eq!(head["result"]["status"], 200);
    assert_eq!(
        head["result"]["headers"]["content-type"],
        "text/event-stream"
    );
    assert_eq!(head["result"]["headers"]["request-id"], "req_gateway_1");
    assert!(head["result"]["headers"].get("content-length").is_none());
    assert!(head["result"]["headers"].get("transfer-encoding").is_none());

    // The bytes, whole and in order.
    assert_eq!(text, ANSWER);

    // The call as the hub sent it: method, path and query, the key where
    // the hub put it, the headers, the body.
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].method, "POST");
    assert_eq!(seen[0].uri, "/v1/messages?beta=true");
    assert_eq!(seen[0].api_key.as_deref(), Some("the-gateway-key"));
    assert_eq!(seen[0].version.as_deref(), Some("2023-06-01"));
    assert_eq!(seen[0].body, "{\"model\":\"glm-5.4\",\"max_tokens\":16}");
    assert!(!dropped.load(Ordering::SeqCst), "the answer ran to its end");

    shutdown.cancel();
}

#[tokio::test]
async fn a_call_the_hub_stops_reading_is_dropped_here() {
    let (gateway, _seen, dropped) = spawn_gateway(true).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, mut ws, _hello) = start_runner(&listener).await;

    support::send_value(
        &mut ws,
        &open_frame("r1", "rc-1", &format!("{gateway}/v1/messages")),
    )
    .await;
    read_first_piece(&mut ws, "r1").await;
    support::send_value(
        &mut ws,
        &json!({"method": "hub.relay_abort", "params": {"callId": "rc-1"}}),
    )
    .await;

    wait_dropped(&dropped).await;
    // And nothing more of it goes out.
    assert_eq!(pieces_within(&mut ws, Duration::from_millis(300)).await, 0);

    // A call the runner never had is not an error.
    support::send_value(
        &mut ws,
        &json!({"method": "hub.relay_abort", "params": {"callId": "rc-none"}}),
    )
    .await;
    shutdown.cancel();
}

#[tokio::test]
async fn when_the_hub_connection_goes_every_call_is_dropped() {
    let (gateway, _seen, dropped) = spawn_gateway(true).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, mut ws, _hello) = start_runner(&listener).await;

    support::send_value(
        &mut ws,
        &open_frame("r1", "rc-1", &format!("{gateway}/v1/messages")),
    )
    .await;
    read_first_piece(&mut ws, "r1").await;
    drop(ws);

    wait_dropped(&dropped).await;
    shutdown.cancel();
}

#[tokio::test]
async fn a_gateway_this_machine_cannot_reach_is_answered_as_that() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, mut ws, _hello) = start_runner(&listener).await;

    // The discard port: nothing listens there.
    support::send_value(
        &mut ws,
        &open_frame("r1", "rc-1", "http://127.0.0.1:9/v1/messages"),
    )
    .await;
    let frame = answer_frame(
        &mut ws,
        tokio::time::Instant::now() + Duration::from_secs(10),
    )
    .await;
    assert_eq!(frame.id.as_deref(), Some("r1"));
    let error = frame.error.expect("an error, not a head");
    assert_eq!(error.code, "gateway-unreachable");
    assert!(
        error.message.contains("could not be reached"),
        "{}",
        error.message
    );

    // And a request that cannot even be built.
    support::send_value(
        &mut ws,
        &json!({"id": "r2", "method": "hub.relay_open", "params": {
            "callId": "rc-2", "method": "POST", "url": "not a url", "headers": {}
        }}),
    )
    .await;
    let frame = answer_frame(
        &mut ws,
        tokio::time::Instant::now() + Duration::from_secs(10),
    )
    .await;
    assert_eq!(frame.id.as_deref(), Some("r2"));
    assert_eq!(frame.error.expect("an error").code, "invalid_params");
    shutdown.cancel();
}
