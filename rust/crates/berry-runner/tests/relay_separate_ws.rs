//! Separate runner relay WebSocket (`2.2-W1-04`) against a fake hub:
//! a runner whose hub welcome advertises `separateRelayWs` opens a second
//! authenticated `/ws/v1/runner-relay` socket in parallel and carries
//! `hub.relay_*` / `runner.relay_*` over it, while an older hub that does
//! not advertise the capability keeps relay traffic on the control socket
//! unchanged. Control `hub.ping` is answered promptly while a relay stream
//! is in flight.

mod support;

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, Method, Uri};
use axum::response::Response;
use base64::Engine;
use berry_protocol::AnyFrame;
use berry_runner::RunnerConfig;
use bytes::Bytes;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response as HandshakeResponse};
use tokio_util::sync::CancellationToken;

const ANSWER: &str = "event: message_start\ndata: {\"type\":\"message_start\"}\n\n\
event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n";

async fn messages(
    State((forever, finished)): State<(bool, Arc<AtomicBool>)>,
    _method: Method,
    _uri: Uri,
    _headers: HeaderMap,
    _body: Bytes,
) -> Response {
    let body: stream::BoxStream<'static, Result<Bytes, Infallible>> = if forever {
        stream::unfold((), |()| async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            Some((Ok(Bytes::from_static(b"event: tick\n\n")), ()))
        })
        .boxed()
    } else {
        stream::iter(
            ANSWER
                .as_bytes()
                .chunks(24)
                .map(|chunk| Ok::<_, Infallible>(Bytes::copy_from_slice(chunk)))
                .collect::<Vec<_>>(),
        )
        .then(|chunk| async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            chunk
        })
        .chain(stream::once(async move {
            finished.store(true, Ordering::SeqCst);
            Ok(Bytes::new())
        }))
        .boxed()
    };
    Response::builder()
        .status(200)
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(body))
        .unwrap()
}

async fn spawn_gateway(forever: bool) -> String {
    let state = (forever, Arc::new(AtomicBool::new(false)));
    let app = Router::new()
        .route("/v1/messages", axum::routing::any(messages))
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind gateway");
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://127.0.0.1:{}", addr.port())
}

/// Raw bytes the burst gateway answers with: a single large body poured out
/// as fast as the socket takes it, so the relay lane carries megabytes of
/// chunk frames while `hub.ping` is measured on the control socket.
const BURST_BYTES: usize = 3 * 1024 * 1024;

async fn burst_messages(
    State((seen_body, _)): State<(Arc<AtomicUsize>, Arc<AtomicBool>)>,
    _method: Method,
    _uri: Uri,
    _headers: HeaderMap,
    body: Bytes,
) -> Response {
    seen_body.store(body.len(), Ordering::SeqCst);
    let piece = Bytes::from(vec![b'x'; 32 * 1024]);
    let chunks = BURST_BYTES / piece.len();
    let stream_body =
        stream::iter((0..chunks).map(move |_| Ok::<_, Infallible>(piece.clone()))).boxed();
    Response::builder()
        .status(200)
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(stream_body))
        .unwrap()
}

async fn spawn_burst_gateway() -> (String, Arc<AtomicUsize>) {
    let seen_body = Arc::new(AtomicUsize::new(0));
    let state = (seen_body.clone(), Arc::new(AtomicBool::new(false)));
    let app = Router::new()
        .route("/v1/messages", axum::routing::any(burst_messages))
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind burst gateway");
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://127.0.0.1:{}", addr.port()), seen_body)
}

async fn accept_ws_info(listener: &TcpListener) -> (support::Ws, String, BTreeMap<String, String>) {
    let (tcp, _) = listener.accept().await.expect("accept ws");
    let captured: Arc<std::sync::Mutex<(String, BTreeMap<String, String>)>> =
        Arc::new(std::sync::Mutex::new((String::new(), BTreeMap::new())));
    let capture = captured.clone();
    let ws = tokio_tungstenite::accept_hdr_async(
        tcp,
        move |request: &Request, response: HandshakeResponse| {
            let mut guard = capture.lock().unwrap_or_else(|e| e.into_inner());
            guard.0 = request.uri().path().to_string();
            for (name, value) in request.headers() {
                if let Ok(value) = value.to_str() {
                    guard
                        .1
                        .insert(name.as_str().to_ascii_lowercase(), value.to_string());
                }
            }
            Ok(response)
        },
    )
    .await
    .expect("ws handshake");
    let guard = captured.lock().unwrap_or_else(|e| e.into_inner());
    (ws, guard.0.clone(), guard.1.clone())
}

async fn accept_runner_hello(ws: &mut support::Ws, advertise_separate: Option<bool>) -> Value {
    let frame = support::next_frame(ws).await.expect("runner.hello frame");
    assert_eq!(frame.method.as_deref(), Some("runner.hello"));
    let id = frame.id.clone().expect("hello id");
    let params = frame.params.unwrap_or(Value::Null);
    let mut result = json!({
        "hubVersion": "fake-hub",
        "protocolVersion": 1,
        "apiVersion": 1
    });
    if let Some(advertise) = advertise_separate {
        result["capabilities"] = json!({"separateRelayWs": advertise});
    }
    support::send_value(ws, &json!({"id": id, "result": result})).await;
    params
}

async fn start_runner(listener: &TcpListener) -> (CancellationToken, support::Ws) {
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-separate-relay".into(),
        agent_spec: format!("acp:{}", support::mock_agent_path()),
        heartbeat_ms: 1000,
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));
    let (mut control, path, headers) = accept_ws_info(listener).await;
    assert_eq!(path, "/ws/v1/runner");
    assert_eq!(
        headers.get("authorization").map(String::as_str),
        Some("Bearer test-token")
    );
    let _hello = accept_runner_hello(&mut control, Some(true)).await;
    (shutdown, control)
}

/// The next frame carrying a `runner.relay_*` answer or the head response.
async fn relay_answer_frame(ws: &mut support::Ws, deadline: tokio::time::Instant) -> AnyFrame {
    loop {
        let until = deadline.min(tokio::time::Instant::now() + Duration::from_secs(5));
        let frame = tokio::time::timeout_at(until, support::next_frame(ws))
            .await
            .expect("an answer frame in time")
            .expect("socket open");
        if matches!(
            frame.method.as_deref(),
            Some("runner.heartbeat") | Some("runner.spool_drained") | Some("hub.ping")
        ) {
            continue;
        }
        return frame;
    }
}

fn open_frame(id: &str, call_id: &str, url: &str) -> Value {
    json!({
        "id": id,
        "method": "hub.relay_open",
        "params": {
            "callId": call_id,
            "method": "POST",
            "url": url,
            "headers": {"x-api-key": "the-gateway-key"},
            "body": "{\"model\":\"glm-5.4\"}"
        }
    })
}

#[tokio::test]
async fn relay_frames_use_the_parallel_authenticated_socket_when_the_hub_supports_it() {
    let gateway = spawn_gateway(false).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, mut control) = start_runner(&listener).await;

    // The runner opens /ws/v1/runner-relay in parallel right after hello.
    let (mut relay, path, headers) =
        tokio::time::timeout(Duration::from_secs(5), accept_ws_info(&listener))
            .await
            .expect("the runner opens the separate relay socket");
    assert_eq!(path, "/ws/v1/runner-relay");
    assert_eq!(
        headers.get("authorization").map(String::as_str),
        Some("Bearer test-token"),
        "same Bearer auth as the control socket"
    );
    assert_eq!(
        headers.get("x-berry-machine-id").map(String::as_str),
        Some("machine-separate-relay"),
        "per-machine identity travels on the relay socket too"
    );
    let relay_hello = accept_runner_hello(&mut relay, Some(true)).await;
    assert_eq!(relay_hello["machineId"], "machine-separate-relay");
    assert_eq!(relay_hello["capabilities"]["separateRelayWs"], true);

    // The hub hands the call over on the relay socket.
    support::send_value(
        &mut relay,
        &open_frame("r1", "rc-1", &format!("{gateway}/v1/messages")),
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut head = None;
    let mut text = String::new();
    loop {
        let frame = relay_answer_frame(&mut relay, deadline).await;
        match frame.method.as_deref() {
            Some("runner.relay_chunk") => {
                let params = frame.params.expect("chunk params");
                assert_eq!(params["callId"], "rc-1");
                text.push_str(
                    std::str::from_utf8(
                        &base64::engine::general_purpose::STANDARD
                            .decode(params["data"].as_str().unwrap())
                            .unwrap(),
                    )
                    .unwrap(),
                );
            }
            Some("runner.relay_end") => break,
            Some("runner.relay_failed") => panic!("relay failed: {:?}", frame.params),
            None if frame.id.as_deref() == Some("r1") => head = Some(frame),
            other => panic!("unexpected frame on relay socket: {other:?}"),
        }
    }
    let head = head.expect("head response");
    assert_eq!(head.result.expect("head result")["status"], 200);
    assert_eq!(text, ANSWER);

    // Nothing of the relay exchange leaked onto the control socket.
    let mut seen_on_control = Vec::new();
    while let Ok(Some(frame)) = tokio::time::timeout(
        Duration::from_millis(200),
        support::next_frame(&mut control),
    )
    .await
    {
        if let Some(method) = frame.method.as_deref()
            && (method.starts_with("hub.relay") || method.starts_with("runner.relay"))
        {
            seen_on_control.push(method.to_string());
        }
    }
    assert!(
        seen_on_control.is_empty(),
        "relay frames stayed off the control socket: {seen_on_control:?}"
    );
    shutdown.cancel();
}

#[tokio::test]
async fn an_older_hub_keeps_relay_on_the_control_socket_without_a_second_connection() {
    let gateway = spawn_gateway(false).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let config = RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-old-hub".into(),
        agent_spec: format!("acp:{}", support::mock_agent_path()),
        heartbeat_ms: 1000,
        ..support::isolated()
    };
    let shutdown = CancellationToken::new();
    tokio::spawn(berry_runner::run_forever(config, shutdown.clone()));
    let (mut control, path, _) = accept_ws_info(&listener).await;
    assert_eq!(path, "/ws/v1/runner");
    // Welcome without `separateRelayWs`: the runner must stay on /ws/v1/runner.
    let _hello = accept_runner_hello(&mut control, None).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(300), listener.accept())
            .await
            .is_err(),
        "no second relay socket is opened against an older hub"
    );

    support::send_value(
        &mut control,
        &open_frame("r1", "rc-1", &format!("{gateway}/v1/messages")),
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    let mut head = None;
    let mut text = String::new();
    loop {
        let frame = relay_answer_frame(&mut control, deadline).await;
        match frame.method.as_deref() {
            Some("runner.relay_chunk") => {
                let params = frame.params.expect("chunk params");
                text.push_str(
                    std::str::from_utf8(
                        &base64::engine::general_purpose::STANDARD
                            .decode(params["data"].as_str().unwrap())
                            .unwrap(),
                    )
                    .unwrap(),
                );
            }
            Some("runner.relay_end") => break,
            Some("runner.relay_failed") => panic!("relay failed: {:?}", frame.params),
            None if frame.id.as_deref() == Some("r1") => head = Some(frame),
            other => panic!("unexpected frame: {other:?}"),
        }
    }
    let head = head.expect("head response");
    assert_eq!(head.result.expect("head result")["status"], 200);
    assert_eq!(text, ANSWER);
    shutdown.cancel();
}

#[tokio::test]
async fn control_ping_is_answered_while_the_relay_socket_streams_heavily() {
    let gateway = spawn_gateway(true).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, mut control) = start_runner(&listener).await;
    let (mut relay, _, _) = tokio::time::timeout(Duration::from_secs(5), accept_ws_info(&listener))
        .await
        .expect("relay socket");
    let _ = accept_runner_hello(&mut relay, Some(true)).await;

    support::send_value(
        &mut relay,
        &open_frame("r1", "rc-1", &format!("{gateway}/v1/messages")),
    )
    .await;
    // Get the head and at least one chunk pouring over the relay socket.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let frame = relay_answer_frame(&mut relay, deadline).await;
        if frame.method.as_deref() == Some("runner.relay_chunk") {
            break;
        }
        assert!(
            frame.id.as_deref() == Some("r1")
                || frame.method.as_deref() == Some("runner.relay_chunk"),
            "unexpected frame while waiting for first chunk: {frame:?}"
        );
    }
    let started = tokio::time::Instant::now();
    support::send_value(&mut control, &json!({"method": "hub.ping", "params": {}})).await;
    let pong = loop {
        let frame = tokio::time::timeout(Duration::from_secs(2), support::next_frame(&mut control))
            .await
            .expect("control socket answers within 2s while relay streams")
            .expect("control socket open");
        if frame.method.as_deref() == Some("hub.pong") {
            break frame;
        }
    };
    assert_eq!(pong.method.as_deref(), Some("hub.pong"));
    assert!(started.elapsed() < Duration::from_secs(2));

    support::send_value(
        &mut relay,
        &json!({"method": "hub.relay_abort", "params": {"callId": "rc-1"}}),
    )
    .await;
    shutdown.cancel();
}

/// `2.2-W1-04`: a large request frame and megabytes of streaming answer
/// chunks on the independent relay WebSocket must not starve control-socket
/// `hub.ping`: the pong comes back promptly while the relay lane is busy, and
/// the whole large answer still arrives intact on the relay socket.
#[tokio::test]
async fn large_relay_frames_do_not_starve_control_hub_ping() {
    let (gateway, seen_body) = spawn_burst_gateway().await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (shutdown, mut control) = start_runner(&listener).await;
    let (mut relay, path, _) =
        tokio::time::timeout(Duration::from_secs(5), accept_ws_info(&listener))
            .await
            .expect("relay socket");
    assert_eq!(path, "/ws/v1/runner-relay");
    let _ = accept_runner_hello(&mut relay, Some(true)).await;

    // 1 MiB request body in one hub.relay_open frame.
    let big_body = "y".repeat(1024 * 1024);
    let mut open = open_frame("r1", "rc-big", &format!("{gateway}/v1/messages"));
    open["params"]["body"] = json!(big_body);
    support::send_value(&mut relay, &open).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut received = 0usize;
    let mut chunks = 0usize;
    loop {
        let frame = relay_answer_frame(&mut relay, deadline).await;
        match frame.method.as_deref() {
            Some("runner.relay_chunk") => {
                let params = frame.params.expect("chunk params");
                assert_eq!(params["callId"], "rc-big");
                let data = params["data"].as_str().expect("base64 data");
                received += base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .expect("valid base64 chunk")
                    .len();
                chunks += 1;
                break;
            }
            Some("runner.relay_end") | Some("runner.relay_failed") => {
                panic!("answer ended before streaming started: {frame:?}")
            }
            None if frame.id.as_deref() == Some("r1") => {}
            other => panic!("unexpected frame before first chunk: {other:?}"),
        }
    }
    assert_eq!(
        seen_body.load(Ordering::SeqCst),
        big_body.len(),
        "the large relay_open body reaches the gateway intact"
    );

    // The relay socket is now pouring megabytes of chunks (and the test is
    // not reading them yet). The control socket must still answer hub.ping.
    let started = tokio::time::Instant::now();
    support::send_value(&mut control, &json!({"method": "hub.ping", "params": {}})).await;
    let pong = loop {
        let frame = tokio::time::timeout(Duration::from_secs(1), support::next_frame(&mut control))
            .await
            .expect("control socket answers hub.ping within 1s while relay carries large frames")
            .expect("control socket open");
        if frame.method.as_deref() == Some("hub.pong") {
            break frame;
        }
    };
    let ping_elapsed = started.elapsed();
    assert_eq!(pong.method.as_deref(), Some("hub.pong"));
    assert!(
        ping_elapsed < Duration::from_secs(1),
        "control hub.ping starved by large relay frames: {ping_elapsed:?}"
    );
    println!(
        "AB_RELAY_PING_RECEIPT W1-04 relay_ws=separate request_frame_bytes={} stream_bytes={} ping_ms={:.2} limit_ms=1000",
        big_body.len(),
        BURST_BYTES,
        ping_elapsed.as_secs_f64() * 1000.0
    );

    // Drain the relay answer: all bytes arrive intact across chunk frames.
    loop {
        let frame = relay_answer_frame(&mut relay, deadline).await;
        match frame.method.as_deref() {
            Some("runner.relay_chunk") => {
                let params = frame.params.expect("chunk params");
                assert_eq!(params["callId"], "rc-big");
                let data = params["data"].as_str().expect("base64 data");
                received += base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .expect("valid base64 chunk")
                    .len();
                chunks += 1;
            }
            Some("runner.relay_end") => break,
            Some("runner.relay_failed") => panic!("relay failed: {:?}", frame.params),
            None if frame.id.as_deref() == Some("r1") => {}
            other => panic!("unexpected frame while draining relay answer: {other:?}"),
        }
    }
    assert_eq!(received, BURST_BYTES);
    assert!(chunks > 1, "large answer arrived as multiple relay chunks");
    shutdown.cancel();
}
