//! The runner's side of the separate relay WebSocket (`/ws/v1/runner-relay`,
//! `2.2-W1-04`).
//!
//! A hub that advertises `separateRelayWs` in its `runner.hello` welcome
//! gets a second authenticated WebSocket opened in parallel with the control
//! connection. `hub.relay_open`, `hub.relay_req_chunk`, `hub.relay_abort`,
//! `hub.relay_pause` and `hub.relay_resume` are read from it, and every
//! answer frame (`runner.relay_chunk` / `runner.relay_end` /
//! `runner.relay_failed` and the gateway head) goes back out on it via its
//! own writer task. The control connection's queue therefore never carries
//! multi-megabyte relay frames and its commands/pings are not starved.
//!
//! A hub that does not advertise the capability (an older hub) is left on
//! the classic path: the control socket keeps handling relay frames and
//! `RelayCallManager` keeps writing through the control outbox.

use std::sync::Arc;
use std::time::{Duration, Instant};

use berry_protocol::{
    AnyFrame, RpcNotification, RpcRequest, RunnerCapabilities, RunnerHello, RunnerRelayOpenParams,
    RunnerRelayReqChunkParams, methods,
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_util::sync::CancellationToken;

use crate::config::RunnerConfig;
use crate::util::{OUTBOUND_QUEUE_ENV, resolve_outbound_queue_capacity};
use crate::ws::Shared;

const RELAY_HELLO_ID: &str = "relay-hello-1";

/// The relay WebSocket address for a hub URL (`ws://host/ws/v1/runtime` ->
/// `ws://host/ws/v1/runtime-relay`, and the legacy `/ws/v1/runner*` pair);
/// query parameters are preserved.
pub fn relay_url(hub_url: &str) -> String {
    let (base, query) = match hub_url.split_once('?') {
        Some((base, query)) => (base, Some(query)),
        None => (hub_url, None),
    };
    let replaced = if let Some(prefix) = base.strip_suffix("/ws/v1/runtime") {
        format!("{prefix}/ws/v1/runtime-relay")
    } else if let Some(prefix) = base.strip_suffix("/ws/v1/runtime/") {
        format!("{prefix}/ws/v1/runtime-relay")
    } else if let Some(prefix) = base.strip_suffix("/ws/v1/runner") {
        format!("{prefix}/ws/v1/runner-relay")
    } else if let Some(prefix) = base.strip_suffix("/ws/v1/runner/") {
        format!("{prefix}/ws/v1/runner-relay")
    } else {
        format!("{}/ws/v1/runtime-relay", base.trim_end_matches('/'))
    };
    match query {
        Some(query) => format!("{replaced}?{query}"),
        None => replaced,
    }
}

/// Whether the hub's welcome says it accepts a separate relay WebSocket.
pub fn hub_supports_separate_relay(hello_result: &Value) -> bool {
    hello_result
        .get("capabilities")
        .and_then(|capabilities| capabilities.get("separateRelayWs"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn relay_hello(shared: &Arc<Shared>, config: &RunnerConfig) -> RunnerHello {
    RunnerHello {
        machine_id: config.machine_id.clone(),
        runner_version: Some(env!("CARGO_PKG_VERSION").to_string()),
        capabilities: Some(RunnerCapabilities {
            separate_relay_ws: true,
            relay_body_zstd: true,
            ..Default::default()
        }),
        namespace: config.namespace.clone(),
        active_turns: None,
        background_sessions: None,
        relays_model_calls: Some(true),
        slot: crate::ab::current_slot().map(|slot| slot.as_str().to_string()),
        generation: crate::ab::current_generation(),
        role: if shared.is_draining() {
            Some("draining".to_string())
        } else {
            crate::ab::enabled().then(|| crate::ab::current_role().as_str().to_string())
        },
    }
}

/// Keep one separate relay WebSocket connected until `cancel` (the control
/// connection ending) or the runner shutting down. A dropped relay socket
/// reconnects with backoff while the control connection stays up; the hub
/// falls back to the control relay lane in between.
pub(crate) async fn run(shared: Arc<Shared>, config: RunnerConfig, cancel: CancellationToken) {
    let url = relay_url(&config.hub_url);
    let mut backoff = Duration::from_millis(500);
    loop {
        if cancel.is_cancelled() || shared.shutdown.is_cancelled() {
            break;
        }
        let started = Instant::now();
        if let Err(err) = run_session(&shared, &config, &url, &cancel).await {
            tracing::warn!(url = %url, error = %err, "runner relay connection failed");
        }
        if cancel.is_cancelled() || shared.shutdown.is_cancelled() {
            break;
        }
        if started.elapsed() >= Duration::from_secs(15) {
            backoff = Duration::from_millis(500);
        }
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = shared.shutdown.cancelled() => break,
            _ = tokio::time::sleep(backoff) => {}
        }
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
}

async fn run_session(
    shared: &Arc<Shared>,
    config: &RunnerConfig,
    url: &str,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let mut request = url
        .into_client_request()
        .map_err(|err| format!("invalid relay url `{url}`: {err}"))?;
    if !config.token.is_empty()
        && let Ok(value) = HeaderValue::from_str(&format!("Bearer {}", config.token))
    {
        request.headers_mut().insert("Authorization", value);
    }
    if !config.machine_id.trim().is_empty()
        && let Ok(value) = HeaderValue::from_str(config.machine_id.trim())
    {
        request.headers_mut().insert("X-Berry-Machine-Id", value);
    }
    let (ws, _response) = tokio::select! {
        _ = cancel.cancelled() => return Ok(()),
        _ = shared.shutdown.cancelled() => return Ok(()),
        connected = tokio_tungstenite::connect_async(request) => {
            connected.map_err(|err| format!("connect to {url} failed: {err}"))?
        }
    };
    tracing::info!(url = %url, machine_id = %config.machine_id, "connected separate relay socket");
    let (sink, mut stream) = ws.split();
    let capacity =
        resolve_outbound_queue_capacity(std::env::var(OUTBOUND_QUEUE_ENV).ok().as_deref());
    let (relay_tx, relay_rx) = mpsc::channel::<String>(capacity);
    let write_wait = Duration::from_millis(config.socket_write_wait_ms.max(1));
    let close = CancellationToken::new();
    let mut writer = tokio::spawn(crate::ws::socket_writer(sink, relay_rx, write_wait, close));
    let outcome = async {
        let hello = RpcRequest {
            id: RELAY_HELLO_ID.to_string(),
            method: methods::RUNNER_HELLO.to_string(),
            params: Some(
                serde_json::to_value(relay_hello(shared, config))
                    .map_err(|err| format!("serialize relay hello: {err}"))?,
            ),
        };
        let hello_text =
            serde_json::to_string(&hello).map_err(|err| format!("serialize relay hello: {err}"))?;
        if relay_tx.send(hello_text).await.is_err() {
            return Err("relay socket closed before hello".to_string());
        }
        let mut pending: Vec<String> = Vec::new();
        loop {
            let text = tokio::select! {
                _ = cancel.cancelled() => return Ok(()),
                _ = shared.shutdown.cancelled() => return Ok(()),
                ended = &mut writer => {
                    return match ended {
                        Ok(Ok(())) => Err("relay writer ended during hello".to_string()),
                        Ok(Err(reason)) => Err(reason),
                        Err(err) => Err(format!("relay writer task failed: {err}")),
                    };
                }
                incoming = stream.next() => match incoming {
                    Some(Ok(Message::Text(text))) => text.to_string(),
                    Some(Ok(Message::Binary(bytes))) => match std::str::from_utf8(&bytes) {
                        Ok(text) => text.to_string(),
                        Err(_) => continue,
                    },
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_))) | None => {
                        return Err("hub closed relay connection during hello".to_string());
                    }
                    Some(Err(err)) => return Err(format!("relay ws error during hello: {err}")),
                    Some(Ok(Message::Frame(_))) => continue,
                }
            };
            let frame: AnyFrame = match serde_json::from_str(&text) {
                Ok(frame) => frame,
                Err(_) => continue,
            };
            if frame.method.is_none() && frame.id.as_deref() == Some(RELAY_HELLO_ID) {
                if let Some(err) = frame.error {
                    return Err(format!("relay hello rejected: {}", err.message));
                }
                break;
            }
            if pending.len() < 64 {
                pending.push(text);
            }
        }
        let token = shared.relay_calls.attach_dedicated_writer(relay_tx.clone());
        let result = relay_event_loop(
            shared,
            &mut stream,
            &mut writer,
            &relay_tx,
            &mut pending,
            cancel,
        )
        .await;
        shared.relay_calls.detach_dedicated_writer(token);
        // The hub closes calls bound to this relay socket when its side sees
        // the socket go; drop the gateway streams here in step with it.
        shared.relay_calls.abort_all();
        result
    }
    .await;
    writer.abort();
    outcome
}

async fn relay_event_loop<R>(
    shared: &Arc<Shared>,
    stream: &mut R,
    writer: &mut tokio::task::JoinHandle<Result<(), String>>,
    tx: &mpsc::Sender<String>,
    pending: &mut Vec<String>,
    cancel: &CancellationToken,
) -> Result<(), String>
where
    R: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    for text in pending.drain(..) {
        handle_relay_frame(shared, tx, &text).await;
    }
    loop {
        tokio::select! {
            _ = cancel.cancelled() => return Ok(()),
            _ = shared.shutdown.cancelled() => return Ok(()),
            ended = &mut *writer => {
                return match ended {
                    Ok(Ok(())) => Err("relay writer ended".to_string()),
                    Ok(Err(reason)) => Err(reason),
                    Err(err) => Err(format!("relay writer task failed: {err}")),
                };
            }
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    handle_relay_frame(shared, tx, text.as_str()).await;
                }
                Some(Ok(Message::Binary(bytes))) => {
                    if let Ok(text) = std::str::from_utf8(&bytes) {
                        handle_relay_frame(shared, tx, text).await;
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(Message::Close(_))) => {
                    return Err("hub closed relay connection".to_string());
                }
                Some(Err(err)) => return Err(format!("relay ws read error: {err}")),
                None => return Err("hub relay connection ended".to_string()),
                Some(Ok(Message::Frame(_))) => {}
            }
        }
    }
}

async fn handle_relay_frame(shared: &Arc<Shared>, tx: &mpsc::Sender<String>, text: &str) {
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(err) => {
            tracing::warn!(error = %err, "ignoring malformed frame on relay socket");
            return;
        }
    };
    let Some(method) = frame.method else {
        return;
    };
    let id = frame.id;
    let params = frame.params.unwrap_or(Value::Null);
    match method.as_str() {
        methods::HUB_RELAY_OPEN => match serde_json::from_value::<RunnerRelayOpenParams>(params) {
            Ok(params) => shared.relay_calls.open(id, params),
            Err(err) => {
                tracing::warn!(error = %err, "invalid hub.relay_open params on relay socket");
                if let Some(id) = id {
                    send_frame(
                        tx,
                        &json!({
                            "id": id,
                            "error": {"code": "invalid_params", "message": err.to_string()}
                        }),
                    )
                    .await;
                }
            }
        },
        methods::HUB_RELAY_REQ_CHUNK => {
            match serde_json::from_value::<RunnerRelayReqChunkParams>(params) {
                Ok(params) => {
                    if let Err(err) = shared.relay_calls.push_req_chunk(params) {
                        tracing::warn!(error = %err, "rejected hub.relay_req_chunk frame");
                    }
                }
                Err(err) => tracing::warn!(error = %err, "invalid hub.relay_req_chunk params"),
            }
        }
        methods::HUB_RELAY_ABORT => match crate::relay_calls::abort_params(params) {
            Ok(params) => {
                shared.relay_calls.discard_req_chunks(&params.call_id);
                shared.relay_calls.abort(&params.call_id);
            }
            Err(err) => tracing::warn!(error = %err, "invalid hub.relay_abort params"),
        },
        methods::HUB_RELAY_PAUSE | methods::HUB_RELAY_RESUME => {
            match crate::relay_calls::abort_params(params) {
                Ok(params) => shared
                    .relay_calls
                    .hold(&params.call_id, method == methods::HUB_RELAY_PAUSE),
                Err(err) => tracing::warn!(error = %err, "invalid relay hold params"),
            }
        }
        methods::HUB_PING => {
            let pong = RpcNotification {
                method: methods::HUB_PONG.to_string(),
                params: Some(json!({"machineId": shared.config.machine_id})),
            };
            if let Ok(text) = serde_json::to_string(&pong) {
                // Never let a full relay writer queue block reading the next
                // relay command (an abort must get through even mid-stream).
                let _ = tx.try_send(text);
            }
        }
        methods::HUB_WELCOME | methods::HUB_ERROR => {}
        other => tracing::debug!(method = %other, "ignored frame on relay socket"),
    }
}

async fn send_frame(tx: &mpsc::Sender<String>, frame: &Value) -> bool {
    match serde_json::to_string(frame) {
        Ok(text) => tx.send(text).await.is_ok(),
        Err(err) => {
            tracing::warn!(error = %err, "a relay frame could not be serialized");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_url_replaces_the_runner_path_and_keeps_the_query() {
        assert_eq!(
            relay_url("ws://127.0.0.1:8787/ws/v1/runtime"),
            "ws://127.0.0.1:8787/ws/v1/runtime-relay"
        );
        assert_eq!(
            relay_url("wss://hub.example/ws/v1/runtime?x=1"),
            "wss://hub.example/ws/v1/runtime-relay?x=1"
        );
        assert_eq!(
            relay_url("ws://127.0.0.1:8787/ws/v1/runner"),
            "ws://127.0.0.1:8787/ws/v1/runner-relay"
        );
        assert_eq!(
            relay_url("ws://hub.example:9000/"),
            "ws://hub.example:9000/ws/v1/runtime-relay"
        );
        assert_eq!(
            relay_url("ws://hub.example"),
            "ws://hub.example/ws/v1/runtime-relay"
        );
        assert_eq!(
            relay_url("wss://hub.example/ws/v1/runner?x=1"),
            "wss://hub.example/ws/v1/runner-relay?x=1"
        );
    }

    #[test]
    fn welcome_capability_controls_the_separate_socket() {
        assert!(hub_supports_separate_relay(&json!({
            "capabilities": {"separateRelayWs": true}
        })));
        assert!(!hub_supports_separate_relay(&json!({
            "capabilities": {"eventBatchAck": true}
        })));
        assert!(!hub_supports_separate_relay(&json!({})));
    }
}
