//! Independent runner relay WebSocket (`/ws/v1/runner-relay`, `2.2-W1-04`).
//!
//! A runner that advertises `separateRelayWs` in `runner.hello` opens a
//! second authenticated WebSocket for model-relay traffic. All relay
//! control/data frames — `hub.relay_open`, `hub.relay_req_chunk`,
//! `hub.relay_abort`, `hub.relay_pause`, `hub.relay_resume` and the runner's
//! `runner.relay_chunk` / `runner.relay_end` / `runner.relay_failed` — take
//! that lane, so a multi-megabyte body or answer never blocks the control
//! connection's `hub.ping`, cancels or permission approvals. Older runners
//! never open this socket and keep the control connection's relay lane as
//! before.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::HeaderMap;
use axum::response::Response;
use berry_protocol::{AnyFrame, RunnerHello, methods};
use futures_util::{FutureExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};
use tokio::time::{Instant, MissedTickBehavior, interval_at};

use crate::state::{AppState, CONNECTION_BUFFER, RunnerHandle};
use crate::ws_util::{notification, rpc_error, rpc_result, send_on_socket, with_runner_ws_limits};

/// A live separate relay connection, keyed by the control connection id it
/// serves. Its `relay_conn_id` fences disconnect cleanup and replacement.
#[derive(Clone, Debug)]
pub struct RelayConnection {
    pub relay_conn_id: u64,
    pub control_conn_id: u64,
    pub machine_id: String,
    pub tx: mpsc::Sender<String>,
    pub shutdown: Arc<Notify>,
}

/// The hub's separate relay connections, by control connection id.
pub type RelayConnections = Arc<tokio::sync::RwLock<HashMap<u64, RelayConnection>>>;

fn chosen_lane(
    fallback: mpsc::Sender<String>,
    relay: Option<&RelayConnection>,
) -> mpsc::Sender<String> {
    relay
        .map(|connection| connection.tx.clone())
        .unwrap_or(fallback)
}

/// The lane a relay frame to `handle` takes: its separate relay WebSocket
/// when one is attached, else the control connection's relay lane (the
/// classic path for runners that predate `separateRelayWs`).
pub async fn relay_lane(state: &AppState, handle: &RunnerHandle) -> mpsc::Sender<String> {
    let guard = state.relay_conns.read().await;
    chosen_lane(handle.relay_tx.clone(), guard.get(&handle.conn_id))
}

/// The control connection `conn_id` went away: close its relay socket (if
/// any) so it cannot outlive the registration it served.
pub async fn control_went_away(state: &AppState, conn_id: u64) {
    let relay = state.relay_conns.write().await.remove(&conn_id);
    if let Some(relay) = relay {
        relay.shutdown.notify_one();
    }
}

/// `GET /ws/v1/runner-relay`: authenticated with the same [`RunnerCaller`]
/// extractor (shared runner token in dual mode, or a per-machine credential
/// bound to `X-Berry-Machine-Id`).
pub async fn runner_relay_ws_handler(
    State(state): State<AppState>,
    _runner: crate::extract::RunnerCaller,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let header_machine_id = headers
        .get("x-berry-machine-id")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    with_runner_ws_limits(ws)
        .on_upgrade(move |socket| handle_relay_socket(state, header_machine_id, socket))
}

async fn handle_relay_socket(
    state: AppState,
    header_machine_id: Option<String>,
    socket: WebSocket,
) {
    let (mut sink, mut stream) = socket.split();
    let write_wait = Duration::from_millis(state.config.socket_write_wait_ms.max(1));
    let hello =
        match tokio::time::timeout(Duration::from_secs(10), wait_relay_hello(&mut stream)).await {
            Ok(Ok((id, Ok(hello)))) => (id, hello),
            Ok(Ok((id, Err(message)))) => {
                let error = match &id {
                    Some(id) => rpc_error(id, "invalid_params", &message),
                    None => notification(
                        methods::HUB_ERROR,
                        json!({"code": "invalid_params", "message": message}),
                    ),
                };
                send_handshake_frame(&mut sink, error, write_wait).await;
                crate::ws_util::finish_socket(&mut sink, false).await;
                return;
            }
            Ok(Err(reason)) => {
                tracing::warn!(reason, "runner relay closed before its hello");
                crate::ws_util::finish_socket(&mut sink, false).await;
                return;
            }
            Err(_) => {
                tracing::warn!("runner relay hello timed out");
                crate::ws_util::finish_socket(&mut sink, false).await;
                return;
            }
        };
    let (hello_id, hello) = hello;
    if let Some(header_id) = header_machine_id.as_deref()
        && header_id != hello.machine_id.trim()
    {
        let message = format!(
            "machine id header {header_id} does not match runner.hello machineId {}",
            hello.machine_id
        );
        let error = match &hello_id {
            Some(id) => rpc_error(id, "machine_id_mismatch", &message),
            None => notification(
                methods::HUB_ERROR,
                json!({"code": "machine_id_mismatch", "message": message}),
            ),
        };
        send_handshake_frame(&mut sink, error, write_wait).await;
        crate::ws_util::finish_socket(&mut sink, false).await;
        return;
    }
    let Some(control_conn_id) = wait_for_control_conn(&state, &hello).await else {
        let message = format!(
            "no control connection registered for machine {}",
            hello.machine_id
        );
        let error = match &hello_id {
            Some(id) => rpc_error(id, "runner_not_connected", &message),
            None => notification(
                methods::HUB_ERROR,
                json!({"code": "runner_not_connected", "message": message}),
            ),
        };
        send_handshake_frame(&mut sink, error, write_wait).await;
        crate::ws_util::finish_socket(&mut sink, false).await;
        return;
    };
    // Answer the runner's relay hello before registering the lane, so the
    // runner's control connection has the handshake reply in order.
    let welcome = serde_json::to_value(crate::ws_runner_state::hub_welcome(&state))
        .unwrap_or_else(|_| json!({}));
    let response = match &hello_id {
        Some(id) => rpc_result(id, welcome),
        None => notification(methods::HUB_WELCOME, welcome),
    };
    if !send_handshake_frame(&mut sink, response, write_wait).await {
        crate::ws_util::finish_socket(&mut sink, false).await;
        return;
    }

    let relay_conn_id = state.next_conn_id();
    let (tx, mut rx) = mpsc::channel::<String>(CONNECTION_BUFFER);
    let shutdown = Arc::new(Notify::new());
    let mut writer_shutdown = state.shutdown.subscribe();
    let mut writer = tokio::spawn(async move {
        while !*writer_shutdown.borrow() {
            tokio::select! {
                biased;
                _ = writer_shutdown.changed() => {}
                text = rx.recv() => match text {
                    Some(text) => {
                        if let Err(reason) =
                            send_on_socket(&mut sink, Message::Text(text.into()), write_wait).await
                        {
                            tracing::warn!(
                                relay_conn_id,
                                reason,
                                "the runner stopped taking relay frames off its socket; closing"
                            );
                            break;
                        }
                    }
                    None => break,
                },
            }
        }
        let stopping = *writer_shutdown.borrow();
        crate::ws_util::finish_socket(&mut sink, stopping).await;
    });

    let previous = {
        let mut guard = state.relay_conns.write().await;
        guard.insert(
            control_conn_id,
            RelayConnection {
                relay_conn_id,
                control_conn_id,
                machine_id: hello.machine_id.clone(),
                tx: tx.clone(),
                shutdown: shutdown.clone(),
            },
        )
    };
    if let Some(old) = previous
        && old.relay_conn_id != relay_conn_id
    {
        // Calls running over the replaced relay socket have nowhere to send
        // their answer: close them before new calls can land on the new one.
        crate::relay::runner_went_away(&state, control_conn_id);
        old.shutdown.notify_one();
    }
    tracing::debug!(
        relay_conn_id,
        control_conn_id,
        machine_id = %hello.machine_id,
        "runner relay connection attached"
    );

    let mut last_rx = Instant::now();
    let ping_period = Duration::from_secs(5);
    let mut ping = interval_at(Instant::now() + ping_period, ping_period);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let silence_secs: u64 = std::env::var("BERRY_RUNNER_SILENCE_LIMIT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|s| s.clamp(15, 300))
        .unwrap_or(45);
    let silence_limit = Duration::from_secs(silence_secs);
    let mut app_shutdown = state.shutdown.subscribe();
    let mut graceful_shutdown = *app_shutdown.borrow();

    let loop_outcome = std::panic::AssertUnwindSafe(async {
        while !graceful_shutdown {
            tokio::select! {
                biased;
                _ = shutdown.notified() => {
                    tracing::debug!(relay_conn_id, control_conn_id, "runner relay connection replaced");
                    break;
                }
                _ = app_shutdown.changed() => {
                    graceful_shutdown = true;
                    break;
                }
                _ = &mut writer => break,
                _ = ping.tick() => {
                    if last_rx.elapsed() > silence_limit {
                        tracing::warn!(
                            relay_conn_id,
                            "runner relay socket silent for more than {}s; dropping",
                            silence_limit.as_secs()
                        );
                        break;
                    }
                    if let Ok(frame) =
                        serde_json::to_string(&notification(methods::HUB_PING, json!({})))
                    {
                        let _ = tx.try_send(frame);
                    }
                }
                incoming = stream.next() => {
                    let Some(incoming) = incoming else { break };
                    let msg = match incoming {
                        Ok(m) => m,
                        Err(_) => break,
                    };
                    last_rx = Instant::now();
                    match msg {
                        Message::Text(text) => {
                            handle_relay_frame(&state, control_conn_id, text.as_str());
                        }
                        Message::Binary(bytes) => {
                            if let Ok(text) = std::str::from_utf8(&bytes) {
                                handle_relay_frame(&state, control_conn_id, text);
                            }
                        }
                        Message::Close(_) => break,
                        Message::Ping(_) | Message::Pong(_) => {}
                    }
                }
            }
        }
    })
    .catch_unwind()
    .await;
    if let Err(panic) = loop_outcome {
        let message = panic
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| panic.downcast_ref::<String>().map(String::as_str))
            .unwrap_or("unknown panic");
        tracing::error!(
            relay_conn_id,
            control_conn_id,
            panic = %message,
            "runner relay loop panicked; closing and cleaning up"
        );
        graceful_shutdown = false;
    }

    let removed = {
        let mut guard = state.relay_conns.write().await;
        if guard
            .get(&control_conn_id)
            .is_some_and(|conn| conn.relay_conn_id == relay_conn_id)
        {
            guard.remove(&control_conn_id);
            true
        } else {
            false
        }
    };
    if graceful_shutdown {
        drop(tx);
        let _ = tokio::time::timeout(Duration::from_secs(1), writer).await;
        return;
    }
    if removed {
        // The relay socket that carried these calls is gone; the control
        // connection may live on and fall back to its own relay lane for new
        // calls, but an answer cut mid-stream cannot be resumed.
        crate::relay::runner_went_away(&state, control_conn_id);
    }
    drop(tx);
    writer.abort();
}

async fn send_handshake_frame(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    frame: Value,
    write_wait: Duration,
) -> bool {
    let Ok(text) = serde_json::to_string(&frame) else {
        return false;
    };
    send_on_socket(sink, Message::Text(text.into()), write_wait)
        .await
        .is_ok()
}

async fn wait_relay_hello(
    stream: &mut futures_util::stream::SplitStream<WebSocket>,
) -> Result<RelayHelloFrame, String> {
    loop {
        match stream.next().await {
            Some(Ok(Message::Text(text))) => {
                if let Some(found) = parse_relay_hello(text.as_str())? {
                    return Ok(found);
                }
            }
            Some(Ok(Message::Binary(bytes))) => {
                if let Ok(text) = std::str::from_utf8(&bytes)
                    && let Some(found) = parse_relay_hello(text)?
                {
                    return Ok(found);
                }
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            Some(Ok(Message::Close(_))) | None => {
                return Err("runner relay closed before hello".to_string());
            }
            Some(Err(err)) => return Err(format!("ws error during relay hello: {err}")),
        }
    }
}

fn parse_relay_hello(text: &str) -> Result<Option<RelayHelloFrame>, String> {
    let frame: AnyFrame =
        serde_json::from_str(text).map_err(|err| format!("invalid relay frame: {err}"))?;
    if frame
        .method
        .as_deref()
        .map(berry_protocol::normalize_runtime_method)
        .as_deref()
        != Some(methods::RUNNER_HELLO)
    {
        return Ok(None);
    }
    let parsed = serde_json::from_value::<RunnerHello>(frame.params.unwrap_or(Value::Null))
        .map_err(|err| err.to_string());
    Ok(Some((frame.id, parsed)))
}

type RelayHelloFrame = (Option<String>, Result<RunnerHello, String>);

async fn wait_for_control_conn(state: &AppState, hello: &RunnerHello) -> Option<u64> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(conn_id) = control_conn_for_hello(state, hello).await {
            return Some(conn_id);
        }
        if Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn control_conn_for_hello(state: &AppState, hello: &RunnerHello) -> Option<u64> {
    let machine_id = hello.machine_id.trim();
    if machine_id.is_empty() {
        return None;
    }
    let role = hello
        .role
        .as_deref()
        .map(str::trim)
        .filter(|role| !role.is_empty())
        .unwrap_or("active")
        .to_ascii_lowercase();
    let slot = hello
        .slot
        .as_deref()
        .map(|slot| slot.trim().to_ascii_lowercase());
    match role.as_str() {
        "candidate" => state
            .candidate_runners
            .read()
            .await
            .get(machine_id)
            .map(|handle| handle.conn_id),
        "draining" => {
            let guard = state.draining_runners.read().await;
            guard.get(machine_id).and_then(|handles| {
                handles
                    .iter()
                    .rev()
                    .find(|handle| {
                        hello
                            .generation
                            .is_none_or(|generation| handle.generation == Some(generation))
                            && slot
                                .as_deref()
                                .is_none_or(|slot| handle.slot.as_deref() == Some(slot))
                    })
                    .or_else(|| handles.last())
                    .map(|handle| handle.conn_id)
            })
        }
        _ => state
            .runners
            .read()
            .await
            .get(machine_id)
            .map(|handle| handle.conn_id),
    }
}

fn handle_relay_frame(state: &AppState, control_conn_id: u64, text: &str) {
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(err) => {
            tracing::debug!(error = %err, "ignoring malformed frame on runner relay socket");
            return;
        }
    };
    let Some(method) = frame.method.clone() else {
        if let Some(id) = frame.id.as_deref() {
            crate::runner_request::resolve_runner_rpc(state, id, frame.error, frame.result);
        }
        return;
    };
    let params = frame.params.unwrap_or(Value::Null);
    let method = berry_protocol::normalize_runtime_method(&method).into_owned();
    match method.as_str() {
        methods::RUNNER_RELAY_CHUNK | methods::RUNNER_RELAY_END | methods::RUNNER_RELAY_FAILED => {
            crate::relay::runner_relay_frame(state, control_conn_id, method.as_str(), params);
        }
        methods::HUB_PONG => {}
        other => tracing::debug!(method = %other, "unknown frame on runner relay socket"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_connected_relay_lane_takes_precedence_over_the_control_lane() {
        let (fallback_tx, mut fallback_rx) = mpsc::channel(1);
        let (relay_tx, mut relay_rx) = mpsc::channel(1);
        let relay = RelayConnection {
            relay_conn_id: 2,
            control_conn_id: 1,
            machine_id: "m".into(),
            tx: relay_tx.clone(),
            shutdown: Arc::new(Notify::new()),
        };
        let chosen = chosen_lane(fallback_tx.clone(), Some(&relay));
        chosen.send("on relay".into()).await.expect("send");
        assert!(fallback_rx.try_recv().is_err());
        assert_eq!(relay_rx.recv().await.as_deref(), Some("on relay"));

        // Without a separate relay connection (an older runner), the
        // control connection's relay lane keeps carrying relay frames.
        let chosen = chosen_lane(fallback_tx, None);
        chosen.send("on control".into()).await.expect("send");
        assert_eq!(fallback_rx.recv().await.as_deref(), Some("on control"));
    }

    #[test]
    fn relay_hello_is_parsed_from_runner_hello_and_other_frames_are_skipped() {
        assert!(
            parse_relay_hello(&json!({"method": "hub.pong"}).to_string())
                .expect("skip")
                .is_none()
        );
        let (id, hello) = parse_relay_hello(
            &json!({
                "id": "relay-hello-1",
                "method": "runner.hello",
                "params": {"machineId": "m-1", "role": "active"}
            })
            .to_string(),
        )
        .expect("parse")
        .expect("a hello");
        assert_eq!(id.as_deref(), Some("relay-hello-1"));
        assert_eq!(hello.expect("valid").machine_id, "m-1");
    }
}
