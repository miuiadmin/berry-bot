//! WS application-level heartbeat tests (M3 B9d): `connect_ws_with_reconnect`
//! sends `client.ping` periodically after connect; a responsive hub's
//! `hub.pong` keeps the connection alive, while a hub that never answers the
//! ping is treated as dead and the supervisor reconnects.

#![cfg(not(target_arch = "wasm32"))]

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use axum::routing::get;
use berry_client_kernel::*;
use serde_json::{Value, json};

#[derive(Default)]
struct PingHubState {
    connections: AtomicUsize,
    hellos: AtomicUsize,
    pings: AtomicUsize,
    pongs_enabled: AtomicBool,
}

async fn ws_handler(State(state): State<Arc<PingHubState>>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| handle_ws(state, socket))
}

async fn ws_send(socket: &mut WebSocket, value: Value) -> Result<(), axum::Error> {
    socket.send(Message::Text(value.to_string().into())).await
}

async fn handle_ws(state: Arc<PingHubState>, mut socket: WebSocket) {
    state.connections.fetch_add(1, Ordering::SeqCst);
    while let Some(next) = socket.recv().await {
        let Ok(Message::Text(text)) = next else {
            continue;
        };
        let Ok(frame) = serde_json::from_str::<Value>(text.as_str()) else {
            continue;
        };
        let Some(method) = frame.get("method").and_then(Value::as_str) else {
            continue;
        };
        let id = frame.get("id").and_then(Value::as_str).map(str::to_string);
        match method {
            "client.hello" => {
                state.hellos.fetch_add(1, Ordering::SeqCst);
                let welcome =
                    json!({"hubVersion": "fake-hub", "protocolVersion": 1, "apiVersion": 1});
                let response = match id {
                    Some(id) => json!({"id": id, "result": welcome}),
                    None => json!({"method": "hub.welcome", "params": welcome}),
                };
                let _ = ws_send(&mut socket, response).await;
            }
            "client.ping" => {
                state.pings.fetch_add(1, Ordering::SeqCst);
                if state.pongs_enabled.load(Ordering::SeqCst) {
                    let _ = ws_send(&mut socket, json!({"method": "hub.pong", "params": {}})).await;
                    if let Some(id) = id {
                        let _ =
                            ws_send(&mut socket, json!({"id": id, "result": {"ok": true}})).await;
                    }
                }
            }
            other => {
                if let Some(id) = id {
                    let _ = ws_send(
                        &mut socket,
                        json!({
                            "id": id,
                            "error": {
                                "code": "method_not_found",
                                "message": format!("unknown method {other}")
                            }
                        }),
                    )
                    .await;
                }
            }
        }
    }
}

async fn spawn_ping_hub() -> (String, Arc<PingHubState>, tokio::task::JoinHandle<()>) {
    let state = Arc::new(PingHubState::default());
    let app = Router::new()
        .route("/ws/v1/client", get(ws_handler))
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

fn config(base: &str, ping_ms: u64) -> BerryClientConfig {
    let ws_url = format!("{}/ws/v1/client", base.replacen("http://", "ws://", 1));
    BerryClientConfig::new(base.to_string(), ws_url, Some("test-token".to_string()))
        .with_client_version("0.1.0-test")
        .with_reconnect_base_delay_ms(10)
        .with_ws_ping_interval_ms(ping_ms)
}

fn notification_counts(seen: &Arc<Mutex<Vec<ClientNotification>>>) -> (usize, usize) {
    let got = seen.lock().unwrap();
    let connected = got
        .iter()
        .filter(|n| matches!(n, ClientNotification::Connected { .. }))
        .count();
    let disconnected = got
        .iter()
        .filter(|n| matches!(n, ClientNotification::Disconnected { .. }))
        .count();
    (connected, disconnected)
}

#[test]
fn ws_ping_interval_config_defaults_and_overrides() {
    let default =
        BerryClientConfig::new("http://127.0.0.1:1", "ws://127.0.0.1:1/ws/v1/client", None);
    assert!(default.ws_ping_interval_ms.is_none());
    assert_eq!(DEFAULT_WS_PING_INTERVAL_MS, 15_000);
    assert_eq!(
        default.ws_ping_interval(),
        Some(Duration::from_millis(15_000))
    );
    assert_eq!(
        default
            .clone()
            .with_ws_ping_interval_ms(100)
            .ws_ping_interval(),
        Some(Duration::from_millis(100))
    );
    assert_eq!(
        default.with_ws_ping_interval_ms(0).ws_ping_interval(),
        None,
        "Some(0) disables the heartbeat"
    );
    // The new field round-trips through serde with its camelCase name.
    let encoded = serde_json::to_value(
        BerryClientConfig::new("http://x", "ws://x", None).with_ws_ping_interval_ms(250),
    )
    .unwrap();
    assert_eq!(encoded["wsPingIntervalMs"], json!(250));
    let decoded: BerryClientConfig =
        serde_json::from_value(json!({"httpUrl": "http://x", "wsUrl": "ws://x"})).unwrap();
    assert!(decoded.ws_ping_interval_ms.is_none());
}

#[tokio::test]
async fn berry_client_ws_heartbeat_keeps_connection_alive_when_pong_arrives() {
    let (base, state, server) = spawn_ping_hub().await;
    state.pongs_enabled.store(true, Ordering::SeqCst);
    let client = BerryClient::new(config(&base, 60));

    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });

    client
        .connect_ws_with_reconnect()
        .await
        .expect("connect_ws_with_reconnect");

    // Several heartbeat rounds complete with pongs answering.
    wait_until("heartbeat pings sent and answered", || async {
        state.pings.load(Ordering::SeqCst) >= 3
    })
    .await;
    tokio::time::sleep(Duration::from_millis(180)).await;

    assert_eq!(
        state.connections.load(Ordering::SeqCst),
        1,
        "healthy heartbeat must not reconnect"
    );
    assert_eq!(state.hellos.load(Ordering::SeqCst), 1);
    let (connected, disconnected) = notification_counts(&seen);
    assert_eq!(connected, 1, "only the initial Connected notification");
    assert_eq!(disconnected, 0, "no Disconnected notification");
    let snapshot = client.snapshot().await;
    assert_eq!(snapshot.connection.status, ConnectionStatus::Connected);
    assert_eq!(snapshot.connection.reconnect_attempt, 0);

    client.disconnect_ws().await;
    server.abort();
}

#[tokio::test]
async fn berry_client_ws_heartbeat_reconnects_when_pong_never_arrives() {
    let (base, state, server) = spawn_ping_hub().await;
    state.pongs_enabled.store(false, Ordering::SeqCst);
    // Ping every 50 ms -> pong timeout is 2 * 50 = 100 ms -> dead at ~150 ms.
    let client = BerryClient::new(config(&base, 50));

    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });

    client
        .connect_ws_with_reconnect()
        .await
        .expect("connect_ws_with_reconnect");

    wait_until("reconnected after heartbeat timeout", || async {
        state.connections.load(Ordering::SeqCst) >= 2
            && state.hellos.load(Ordering::SeqCst) >= 2
            && state.pings.load(Ordering::SeqCst) >= 1
    })
    .await;

    wait_until("Connected notification after reconnect", || async {
        let (connected, disconnected) = notification_counts(&seen);
        connected >= 2
            && disconnected >= 1
            && client.snapshot().await.connection.status == ConnectionStatus::Connected
    })
    .await;

    let snapshot = client.snapshot().await;
    assert_eq!(snapshot.connection.status, ConnectionStatus::Connected);
    assert_eq!(snapshot.connection.reconnect_attempt, 0);
    assert_eq!(snapshot.connection.hub_version.as_deref(), Some("fake-hub"));

    // disconnect_ws stops the supervisor (and its heartbeat) for good.
    client.disconnect_ws().await;
    assert_eq!(
        client.state().await.connection.status,
        ConnectionStatus::Disconnected
    );
    let connections_after_disconnect = state.connections.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        state.connections.load(Ordering::SeqCst),
        connections_after_disconnect,
        "no reconnect after explicit disconnect_ws"
    );

    client.shutdown().await;
    server.abort();
}
