//! Runner WebSocket endpoint (`/ws/v1/runner`).
//!
//! Frames are JSON `AnyFrame`s: `runner.hello`, `runner.heartbeat`,
//! `runner.event`, `runner.command.receipt`.

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use berry_protocol::{
    API_VERSION, AnyFrame, BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, HubWelcome,
    PROTOCOL_VERSION, RunnerCommandReceipt, RunnerEventBatch, RunnerHello,
    RunnerSessionStateParams, methods, native_session_metadata_key,
};
use berry_store::{AppendOutcome, NewMachine, NewMessage as StoreNewMessage};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};
use tokio::time::{Duration, Instant, MissedTickBehavior, interval_at};

use crate::auth::{bearer_from_headers, token_matches};
use crate::error::ApiError;
use crate::state::{AppState, CONNECTION_BUFFER, RunnerHandle, broadcast_event, now_ms};
use crate::ws_util::{notification, rpc_error, rpc_result, send_value, with_runner_ws_limits};

/// Maximum events accepted in one `runner.event` batch (M-11). Larger batches
/// are rejected whole with RPC error `too_large` and nothing is persisted.
pub const RUNNER_EVENT_MAX_BATCH: usize = 256;
/// Maximum serialized JSON payload size for one event (M-11; 2 MiB since a
/// long settled answer or a large tool output is a single event). Tool
/// results carrying inline base64 images may be larger still
/// (`MAX_INLINE_IMAGE_PAYLOAD_BYTES`).
pub const MAX_EVENT_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;
/// A tool result carrying inline base64 images may be much larger; the hub
/// turns the bytes into a session file and strips them from what it forwards.
pub const MAX_INLINE_IMAGE_PAYLOAD_BYTES: usize = 8 * 1024 * 1024;
/// Column-length limits mirroring `session_events` (M-11).
const MAX_EVENT_ID_CHARS: usize = 128;
const MAX_SESSION_ID_CHARS: usize = 64;
const MAX_TURN_ID_CHARS: usize = 128;
/// Allowed `runner.command.receipt.state` values (L-10).
const RECEIPT_STATES: &[&str] = &["accepted", "applied", "rejected", "failed"];
/// `commands.command_id` column length (L-10).
const MAX_COMMAND_ID_CHARS: usize = 128;

/// Reply with an RPC error (when `id` is present) or a `hub.error`
/// notification (when it is not).
async fn respond_runner_error(
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    code: &str,
    message: &str,
) -> bool {
    match id {
        Some(id) => send_value(out_tx, &rpc_error(&id, code, message)).await,
        None => {
            let n = notification(
                methods::HUB_ERROR,
                json!({"code": code, "message": message}),
            );
            send_value(out_tx, &n).await
        }
    }
}

/// What a correlation id longer than its column becomes: the head of the id,
/// an ellipsis, and the first 16 hex digits of the digest of the whole of it
/// — as long as the column, and still one value per id. An agent's own id
/// for a tool call is an event's correlation id as it is, and some are long:
/// a DSH subagent's carries its parent's call id in front of its own. Refusing
/// the event for it lost the tool calls of every such subagent, and left them
/// in the runner's spool to be split and dropped again at each reconnect —
/// 1,540 of them on 2026-12-29, a replay of three minutes behind them.
fn bound_correlation_id(correlation_id: &str) -> String {
    let head: String = correlation_id
        .chars()
        .take(MAX_EVENT_ID_CHARS - "…0000000000000000".chars().count())
        .collect();
    format!("{head}…{}", &crate::auth::sha256_hex(correlation_id)[..16])
}

/// Per-event validation for `runner.event` (M-11). Any violation rejects the
/// whole batch before anything is written (see `handle_events`).
fn validate_runner_event(event: &BerryEvent) -> Result<(), (&'static str, String)> {
    if event.schema_version != BERRY_EVENT_SCHEMA_VERSION {
        return Err((
            "invalid_params",
            format!(
                "unsupported schemaVersion {} (expected {BERRY_EVENT_SCHEMA_VERSION})",
                event.schema_version
            ),
        ));
    }
    if event.event_id.trim().is_empty() {
        return Err(("invalid_params", "eventId must not be empty".to_string()));
    }
    if event.event_id.chars().count() > MAX_EVENT_ID_CHARS {
        return Err((
            "invalid_params",
            format!("eventId must be at most {MAX_EVENT_ID_CHARS} characters"),
        ));
    }
    if event.session_id.trim().is_empty() {
        return Err(("invalid_params", "sessionId must not be empty".to_string()));
    }
    if event.session_id.chars().count() > MAX_SESSION_ID_CHARS {
        return Err((
            "invalid_params",
            format!("sessionId must be at most {MAX_SESSION_ID_CHARS} characters"),
        ));
    }
    if let Some(turn_id) = &event.turn_id
        && turn_id.chars().count() > MAX_TURN_ID_CHARS
    {
        return Err((
            "invalid_params",
            format!("turnId must be at most {MAX_TURN_ID_CHARS} characters"),
        ));
    }
    if let Some(parent_event_id) = &event.parent_event_id
        && parent_event_id.chars().count() > MAX_EVENT_ID_CHARS
    {
        return Err((
            "invalid_params",
            format!("parentEventId must be at most {MAX_EVENT_ID_CHARS} characters"),
        ));
    }
    // A correlation id that is too long for its column is not refused: it is
    // kept in a form that fits (`bound_correlation_id`, in `handle_events`).
    let payload = serde_json::to_vec(&event.payload).map_err(|err| {
        (
            "invalid_params",
            format!("payload is not serializable: {err}"),
        )
    })?;
    // An image the runner still carries as bytes — in a tool result or as an
    // assistant's own `artifact.image` — may exceed the ordinary event limit;
    // the hub turns those bytes into a session file before it stores anything.
    let is_inline_source = |source: &Value| {
        matches!(
            source.get("type").and_then(Value::as_str),
            Some("base64") | Some("url")
        )
    };
    let inline_image = match &event.payload {
        BerryEventPayload::ToolCompleted { tool } | BerryEventPayload::ToolFailed { tool } => {
            tool.output.as_ref().is_some_and(|output| {
                matches!(output, Value::Array(blocks) if blocks.iter().any(|block| {
                    block.get("type").and_then(Value::as_str) == Some("image")
                        && block.get("source").is_some_and(is_inline_source)
                }))
            })
        }
        BerryEventPayload::ArtifactImage { source, .. } => {
            source.as_ref().is_some_and(is_inline_source)
        }
        _ => false,
    };
    let max_payload = if inline_image {
        MAX_INLINE_IMAGE_PAYLOAD_BYTES
    } else {
        MAX_EVENT_PAYLOAD_BYTES
    };
    if payload.len() > max_payload {
        return Err((
            "too_large",
            format!(
                "event payload is {} bytes (max {max_payload})",
                payload.len()
            ),
        ));
    }
    Ok(())
}

pub async fn runner_ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let token = bearer_from_headers(&headers).or_else(|| query.get("token").cloned());
    if !token_matches(state.config.runner_token.as_deref(), token.as_deref()) {
        return ApiError::unauthorized("invalid or missing runner token").into_response();
    }
    with_runner_ws_limits(ws).on_upgrade(move |socket| handle_runner_socket(state, socket))
}

async fn handle_runner_socket(state: AppState, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(CONNECTION_BUFFER);
    let mut writer_shutdown = state.shutdown.subscribe();
    let conn_id = state.next_conn_id();
    let write_wait = Duration::from_millis(state.config.socket_write_wait_ms.max(1));
    // Every frame goes out with a bound (`socket_write_wait_ms`):
    // a runner that stopped reading does not hold this task, and so does not
    // hold what waits on the queue it drains — the loop below included.
    let mut writer = tokio::spawn(async move {
        while !*writer_shutdown.borrow() {
            tokio::select! {
                biased;
                _ = writer_shutdown.changed() => {}
                text = out_rx.recv() => match text {
                    Some(text) => {
                        if let Err(reason) = crate::ws_util::send_on_socket(
                            &mut sink,
                            Message::Text(text.into()),
                            write_wait,
                        )
                        .await
                        {
                            tracing::warn!(
                                conn_id,
                                reason,
                                "the runner stopped taking frames off its socket; closing the connection"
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
    let shutdown = Arc::new(Notify::new());
    let mut machine_id: Option<String> = None;
    // Namespace asserted by `runner.hello` on this connection (M-03).
    let mut namespace: Option<String> = None;
    // A dead/half-open socket can keep accepting km-level writes while the
    // runner receives nothing. Ping every 5 s; without any frame from the
    // runner for 20 s the connection is dropped (machine offline; prompts are
    // re-queued when it reconnects).
    let mut last_rx = Instant::now();
    let ping_period = Duration::from_secs(5);
    // Runners heartbeat every 15 s; configurable via `BERRY_RUNNER_SILENCE_LIMIT_SECS`
    // (default 45 s = three heartbeats, clamped 15..=300 s; owner-13 / A-05).
    let silence_secs: u64 = std::env::var("BERRY_RUNNER_SILENCE_LIMIT_SECS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|s| s.clamp(15, 300))
        .unwrap_or(45);
    let silence_limit = Duration::from_secs(silence_secs);
    let mut ping = interval_at(Instant::now() + ping_period, ping_period);
    ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut app_shutdown = state.shutdown.subscribe();
    let mut graceful_shutdown = *app_shutdown.borrow();

    while !graceful_shutdown {
        tokio::select! {
            biased;
            _ = shutdown.notified() => {
                tracing::info!(conn_id, "runner connection replaced by a newer connection");
                break;
            }
            _ = app_shutdown.changed() => {
                graceful_shutdown = true;
                tracing::info!(conn_id, "hub shutting down; closing runner connection");
                break;
            }
            // The writer ended: the socket failed, or the runner stopped
            // taking frames off it. The connection is over.
            _ = &mut writer => break,
            _ = ping.tick() => {
                if last_rx.elapsed() > silence_limit {
                    tracing::warn!(conn_id, "runner connection silent for more than {}s; dropping", silence_limit.as_secs());
                    break;
                }
                if let Ok(frame) = serde_json::to_string(&notification(methods::HUB_PING, json!({}))) {
                    let _ = out_tx.try_send(frame);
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
                        let keep = handle_frame(
                            &state,
                            conn_id,
                            &mut machine_id,
                            &mut namespace,
                            &shutdown,
                            &out_tx,
                            text.as_str(),
                        )
                        .await;
                        if !keep {
                            break;
                        }
                        // The time this hub itself spent handling the frame is
                        // not the runner being silent; without this a slow
                        // database step in a handler could make the ping tick
                        // drop the very runner whose frame was being handled.
                        last_rx = Instant::now();
                    }
                    Message::Binary(_) => {}
                    Message::Close(_) => break,
                    Message::Ping(_) | Message::Pong(_) => {}
                }
            }
        }
    }

    if graceful_shutdown {
        // A swap, not a lost runner: do not mark the machine offline or end
        // its turns — the next process receives the runner's hello and its
        // running turns within a second. Just put the Close frame on the wire.
        drop(out_tx);
        let _ = tokio::time::timeout(Duration::from_secs(1), writer).await;
        return;
    }

    // Disconnect cleanup: only unregister / mark offline when this connection
    // is still the current registration for its machine. Mark offline before
    // removing the registry entry so "runner_unavailable" implies the machine
    // row is already offline.
    if let Some(mid) = machine_id {
        let _ = state
            .advance_runner_handshake(&mid, berry_domain::HandshakeEvent::Disconnected { conn_id });
        // Whether this connection is still its machine's registration, and
        // (from its own hello, never a newer connection's) whether it keeps
        // its turns across a reconnect.
        let current = {
            let guard = state.runners.read().await;
            guard
                .get(&mid)
                .filter(|h| h.conn_id == conn_id)
                .map(|h| h.keeps_turns)
        };
        let is_current = current.is_some();
        let keeps_turns = current.unwrap_or(false);
        // A newer connection for the same machine may register while this
        // cleanup is in flight (a runner that reconnected, and said in its
        // hello which turns it still runs): each step looks again, and a
        // machine that was taken over is left to the newcomer.
        let still_current = || async {
            state
                .runners
                .read()
                .await
                .get(&mid)
                .map(|h| h.conn_id == conn_id)
                .unwrap_or(false)
        };
        if is_current {
            if let Err(err) = state.store.mark_machine_offline(&mid).await {
                tracing::warn!(error = %err, machine_id = %mid, "failed to mark machine offline");
            }
            crate::activity::record_observation(
                &state,
                namespace.as_deref().unwrap_or("default"),
                None,
                Some(&mid),
                "machine.offline",
                Some(&mid),
                None,
            )
            .await;
            crate::list_changes::note_machine(&state, &mid).await;
            // Prompts this connection carried and the runner never accepted
            // (no `accepted` receipt: their messages are still `sent`) go back
            // to the queue at once — before the active-placeholder sweep
            // below, so their unstarted placeholders are dropped here and not
            // suspended for a runner that will never report them.
            crate::queue::reclaim_unaccepted_prompts(&state, &mid, conn_id).await;
            // No runner is online for this machine anymore: clear its sessions'
            // active-turn tracking (unless a newer connection took over and
            // reported the turns it still runs). Queued prompts stay in the
            // durable `session_prompt_queue` table and are retried when the
            // runner reconnects (`runner.hello`).
            // A runner that keeps its turns may well come back still running
            // them: they wait for its word (`keeps_turns`), and no longer
            // than the hub waits for a runner that never comes back
            // (`queue::SUSPENDED_TURN_MAX_MS`).
            crate::queue::clear_machine_active_turns_if_current(&state, &mid, conn_id, keeps_turns)
                .await;
            // Running background tasks cannot survive the runner process
            // going away: tombstone them with `background.lost` (D-08). A
            // runner that keeps its turns across a reconnect may well still be
            // running them, so for it this waits for its next hello, which
            // says which turns — and so which tasks — are still alive.
            if still_current().await && !keeps_turns {
                crate::queue::mark_runner_background_lost(&state, &mid, &[], "runner_offline")
                    .await;
            }
            let mut guard = state.runners.write().await;
            if guard
                .get(&mid)
                .map(|h| h.conn_id == conn_id)
                .unwrap_or(false)
            {
                guard.remove(&mid);
            } else {
                // Taken over while this ran: the machine is online, whatever
                // was marked of it a moment ago.
                drop(guard);
                if let Err(err) = state
                    .store
                    .upsert_machine(NewMachine {
                        id: mid.clone(),
                        online: true,
                        ..Default::default()
                    })
                    .await
                {
                    tracing::warn!(error = %err, machine_id = %mid, "failed to mark machine online again");
                }
            }
        }
    }

    // A connection that went away before its spool-drained signal settles
    // nothing; the next hello will name its turns again.
    state
        .awaiting_spool_drain
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&conn_id);
    // Any terminals opened on this runner connection are dead: remove them and
    // synthesize `terminal.exit` for their clients (also covers a connection
    // replaced by a newer hello for the same machine).
    crate::terminal::cleanup_runner_terminals(&state, conn_id);
    // Nor can a model call it was making for the hub go on: its answer has
    // no way back.
    crate::relay::runner_went_away(&state, conn_id);
    drop(out_tx);
    writer.abort();
}

async fn handle_frame(
    state: &AppState,
    conn_id: u64,
    machine_id: &mut Option<String>,
    namespace: &mut Option<String>,
    shutdown: &Arc<Notify>,
    out_tx: &mpsc::Sender<String>,
    text: &str,
) -> bool {
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(err) => {
            let n = notification(
                methods::HUB_ERROR,
                json!({"code": "invalid_frame", "message": err.to_string()}),
            );
            return send_value(out_tx, &n).await;
        }
    };
    let Some(method) = frame.method.clone() else {
        // The answer to a request the hub sent this runner (`hub.collect`).
        if let Some(id) = frame.id {
            let pending = state
                .runner_rpc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&id);
            if let Some(tx) = pending {
                let answer = match frame.error {
                    Some(err) => Err(err),
                    None => Ok(frame.result.unwrap_or(Value::Null)),
                };
                let _ = tx.send(answer);
            }
        }
        return true;
    };
    let id = frame.id.clone();
    let params = frame.params.clone().unwrap_or(Value::Null);

    match method.as_str() {
        methods::RUNNER_HELLO => {
            handle_hello(
                state, conn_id, machine_id, namespace, shutdown, out_tx, id, params,
            )
            .await
        }
        methods::RUNNER_HEARTBEAT => handle_heartbeat(state, machine_id, out_tx, id, params).await,
        methods::RUNNER_EVENT => {
            handle_events(
                state,
                machine_id.as_deref(),
                namespace.as_deref(),
                out_tx,
                id,
                params,
            )
            .await
        }
        methods::RUNNER_COMMAND_RECEIPT => handle_command_receipt(state, out_tx, id, params).await,
        methods::RUNNER_SESSION_STATE => {
            handle_session_state(
                state,
                out_tx,
                id,
                machine_id.as_deref(),
                namespace.as_deref(),
                params,
            )
            .await
        }
        methods::RUNNER_SPOOL_DRAINED => handle_spool_drained(state, conn_id, out_tx, id).await,
        methods::RUNNER_TERMINAL_OUTPUT => {
            crate::terminal::handle_runner_terminal_output(
                state,
                machine_id.as_deref(),
                out_tx,
                id,
                params,
            )
            .await
        }
        methods::RUNNER_TERMINAL_EXIT => {
            crate::terminal::handle_runner_terminal_exit(
                state,
                machine_id.as_deref(),
                out_tx,
                id,
                params,
            )
            .await
        }
        methods::RUNNER_TERMINAL_ERROR => {
            crate::terminal::handle_runner_terminal_error(
                state,
                machine_id.as_deref(),
                out_tx,
                id,
                params,
            )
            .await
        }
        methods::RUNNER_RELAY_CHUNK | methods::RUNNER_RELAY_END | methods::RUNNER_RELAY_FAILED => {
            crate::relay::runner_relay_frame(state, conn_id, method.as_str(), params);
            true
        }
        other => {
            tracing::debug!(method = %other, "unknown runner method");
            if let Some(id) = id {
                send_value(
                    out_tx,
                    &rpc_error(&id, "method_not_found", &format!("unknown method {other}")),
                )
                .await
            } else {
                true
            }
        }
    }
}

/// The runner's offline spool is exhausted: settle the turns its hello did
/// not name and mark its background tasks lost, exactly as if the fixed
/// settle delay had elapsed — but at the moment the last replayed event is
/// in, with no window for a replayed `turn.ended` to duplicate the end.
/// Heard, the connection is one prompts can go to again: what the machine's
/// sessions have queued goes out then, in its turn.
async fn handle_spool_drained(
    state: &AppState,
    conn_id: u64,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
) -> bool {
    let pending = {
        state
            .awaiting_spool_drain
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&conn_id)
            .cloned()
    };
    let Some(pending) = pending else {
        return match id {
            Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
            None => true,
        };
    };
    let _ = state.advance_runner_handshake(
        &pending.machine_id,
        berry_domain::HandshakeEvent::SpoolDrained { conn_id },
    );
    let current = state
        .runners
        .read()
        .await
        .get(&pending.machine_id)
        .map(|handle| handle.conn_id);
    let heard = current == Some(conn_id);
    if heard {
        crate::queue::mark_runner_background_lost(
            state,
            &pending.machine_id,
            &pending.background_alive,
            "runner_reconnected",
        )
        .await;
        // Still a connection the hub has not heard, so the settling hands
        // nothing out itself: that is done below, once it is heard and the
        // signal is answered.
        crate::queue::end_turns_the_runner_no_longer_runs(
            state,
            &pending.machine_id,
            &pending.alive,
            pending.connected_at,
            Some(conn_id),
        )
        .await;
    }
    let keep = match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    };
    if heard && keep {
        // Heard, from this moment: the connection leaves the map and the
        // machine's queues are read under one hold of the gate, so a prompt
        // posted while it was still waiting is either one of them or goes
        // straight to it.
        let _gate = state.queue_gate.lock().await;
        state
            .awaiting_spool_drain
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(&conn_id);
        crate::queue::dispatch_machine_queues_locked(state, &pending.machine_id).await;
    }
    keep
}

fn hub_welcome(state: &AppState) -> HubWelcome {
    HubWelcome {
        hub_version: state.config.hub_version.clone(),
        protocol_version: PROTOCOL_VERSION,
        api_version: API_VERSION,
        // What this hub promises the runner; a runner that knows a name acts
        // on it and one that does not ignores it.
        limits: Some(json!({"eventBatchMax": RUNNER_EVENT_MAX_BATCH})),
        capabilities: Some(json!({
            "eventBatchAck": true,
            "acceptedReceipt": true,
            "activeTurns": true,
            "steer": true,
            "relayBodyZstd": true,
        })),
    }
}

#[allow(clippy::too_many_arguments)]
async fn handle_hello(
    state: &AppState,
    conn_id: u64,
    machine_id: &mut Option<String>,
    namespace: &mut Option<String>,
    shutdown: &Arc<Notify>,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let hello: RunnerHello = match serde_json::from_value(params) {
        Ok(h) => h,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };

    // M-03: bind the connection to the machine namespace asserted in hello
    // (blank/missing -> "default"). Events and commands are only routed for
    // sessions whose namespace matches this connection.
    let hello_namespace = hello
        .namespace
        .as_deref()
        .map(str::trim)
        .filter(|ns| !ns.is_empty())
        .unwrap_or("default")
        .to_string();
    *machine_id = Some(hello.machine_id.clone());
    *namespace = Some(hello_namespace.clone());
    let machine_id = hello.machine_id.clone();
    // When this connection arrived: what was handed out before it went to one
    // that is gone.
    let connected_at = now_ms();

    if let Ok(Some(existing)) = state.store.get_machine(&hello.machine_id).await
        && existing.namespace != hello_namespace
    {
        tracing::warn!(
            machine_id = %hello.machine_id,
            stored_namespace = %existing.namespace,
            hello_namespace = %hello_namespace,
            "runner.hello namespace differs from registered machine namespace; events/commands for other namespaces will be rejected"
        );
    }
    if let Err(err) = state
        .store
        .upsert_machine(NewMachine {
            id: hello.machine_id.clone(),
            namespace: Some(hello_namespace.clone()),
            name: None,
            runner_version: hello.runner_version.clone(),
            capabilities: hello
                .capabilities
                .as_ref()
                .and_then(|capabilities| serde_json::to_value(capabilities).ok()),
            online: true,
        })
        .await
    {
        tracing::warn!(error = %err, machine_id = %hello.machine_id, "failed to upsert machine on hello");
    }
    crate::activity::record_observation(
        state,
        &hello_namespace,
        None,
        Some(&hello.machine_id),
        "machine.online",
        hello.runner_version.as_deref(),
        Some(json!({"runnerVersion": hello.runner_version})),
    )
    .await;
    crate::list_changes::note_machine(state, &hello.machine_id).await;
    let welcome = serde_json::to_value(hub_welcome(state)).unwrap_or_else(|_| json!({}));
    let keep = match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, welcome)).await,
        None => {
            let n = notification(methods::HUB_WELCOME, welcome);
            send_value(out_tx, &n).await
        }
    };
    if !keep {
        return false;
    }
    // What the runner says it still runs, and whether it will say when its
    // offline spool is drained — both read before the runner can be handed
    // anything, because the second decides whether it is handed anything
    // yet: a connection that has not said that is one the hub has not
    // heard (`AppState::is_replaying_spool`).
    // The background tasks still listed for its sessions are only as alive as
    // the turns it says it is running; the rest went with whatever the runner
    // went through before this hello (a restart, a lost process). A runner
    // that reports no turns keeps none.
    let alive: Vec<String> = hello
        .active_turns
        .iter()
        .flatten()
        .map(|turn| turn.session_id.clone())
        .collect();
    // A warm agent process keeps its background jobs across turns: a session
    // the hello names there keeps its tasks alive even with no open turn.
    let mut background_alive = alive.clone();
    for session_id in hello.background_sessions.iter().flatten() {
        if !background_alive.contains(session_id) {
            background_alive.push(session_id.clone());
        }
    }
    let signals_spool_drained =
        crate::availability::advertised_spool_drained(hello.capabilities.as_ref());
    if signals_spool_drained && hello.active_turns.is_some() {
        // The runner will tell us when its offline spool is drained; until
        // then a turn it did not name may still end by its own replayed
        // `turn.ended`, and a prompt the hub has back in its queue may turn
        // out to have run. Background loss, the hub-written ends and every
        // prompt of the machine wait for that signal instead of a fixed
        // delay — so it is noted here, before the connection is registered:
        // a prompt can go out the moment it is.
        state
            .awaiting_spool_drain
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(
                conn_id,
                crate::state::PendingSpoolDrain {
                    machine_id: machine_id.clone(),
                    alive: alive.clone(),
                    background_alive: background_alive.clone(),
                    connected_at,
                },
            );
    }
    // Register the runner only *after* its welcome response is on the wire:
    // commands dispatched by concurrent HTTP requests must queue behind the
    // handshake response, otherwise the runner (which ignores notifications
    // while waiting for hello-1) would drop the first prompt.
    let handle = RunnerHandle {
        conn_id,
        connected_at_ms: crate::state::now_ms(),
        tx: out_tx.clone(),
        shutdown: shutdown.clone(),
        namespace: hello_namespace.clone(),
        agents: crate::availability::advertised_agents(hello.capabilities.as_ref()),
        keeps_turns: hello.active_turns.is_some(),
        relays: hello.relays_model_calls.unwrap_or(false),
        local: crate::availability::advertised_local(hello.capabilities.as_ref()),
        steers: crate::availability::advertised_steer(hello.capabilities.as_ref()),
        awaits_prompt_receipt: crate::availability::advertised_prompt_receipt(
            hello.capabilities.as_ref(),
        ),
        relay_zstd: crate::availability::advertised_relay_zstd(hello.capabilities.as_ref()),
        build_sha256: crate::availability::advertised_build_sha256(hello.capabilities.as_ref()),
    };
    // A newly connected runner clears any pending `drain-then-upgrade` hold on
    // this machine and advances the pure `berry-domain` handshake state machine.
    state.set_machine_draining(&machine_id, false);
    let _ = state.advance_runner_handshake(
        &machine_id,
        berry_domain::HandshakeEvent::HelloReceived {
            conn_id,
            supports_spool_drained: hello.capabilities.as_ref().is_some_and(|c| c.spool_drained),
            resume_cut_prompts: Vec::new(),
        },
    );
    let old = {
        let mut guard = state.runners.write().await;
        guard.insert(machine_id.clone(), handle)
    };
    if let Some(old) = old {
        let replaced = notification(
            methods::HUB_ERROR,
            json!({
                "code": "connection_replaced",
                "message": "runner connection replaced by a newer connection"
            }),
        );
        if let Ok(text) = serde_json::to_string(&replaced) {
            let _ = old.tx.try_send(text);
        }
        old.shutdown.notify_one();
    }
    // A fresh hello replaces any previous connection for this machine: clear
    // stale active tracking, put back the turns this runner says it is still
    // running, and try to dispatch the head of each session's queue (runner
    // reconnect auto-dispatch). For a connection that has not said its spool
    // is drained, that try hands out nothing: its queues go out with the
    // signal (`handle_spool_drained`).
    crate::queue::dispatch_queue_for_machine(
        state,
        &machine_id,
        hello.active_turns.as_deref().unwrap_or(&[]),
        conn_id,
    )
    .await;
    // A `resume` upgrade: this hello on the new build is the moment the turns
    // the upgrade cut go in again.
    crate::runner_builds::resume_after_upgrade(
        state,
        &machine_id,
        crate::availability::advertised_build_sha256(hello.capabilities.as_ref()).as_deref(),
    )
    .await;
    if !signals_spool_drained || hello.active_turns.is_none() {
        // A runner that does not signal spool drain (or that reports no turns):
        // the background tasks alive are those of the sessions it named as
        // running a turn or still running a job outside one.
        crate::queue::mark_runner_background_lost(
            state,
            &machine_id,
            &background_alive,
            "runner_reconnected",
        )
        .await;
        // The turns it does not report are over, whatever the session still
        // says: what happened while the two were apart is still on its way
        // (the spool replayed after hello), so wait the settle delay. A turn
        // that ended in between ends by its own word.
        if hello.active_turns.is_some() {
            let state = state.clone();
            let machine_id = machine_id.clone();
            let alive = alive.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(
                    crate::queue::RUNNER_TURNS_SETTLE_DELAY_SECS,
                ))
                .await;
                // Another connection may have replaced this one meanwhile; it speaks for the machine now.
                let current = state
                    .runners
                    .read()
                    .await
                    .get(&machine_id)
                    .map(|handle| handle.conn_id);
                if current != Some(conn_id) {
                    return;
                }
                crate::queue::end_turns_the_runner_no_longer_runs(
                    &state,
                    &machine_id,
                    &alive,
                    connected_at,
                    Some(conn_id),
                )
                .await;
            });
        }
    }
    // A runner that can have its setup read hands its gateways' keys up
    // when its record is missing or stale (E-07).
    crate::model_catalog_http::collect_if_stale(state, &machine_id, hello.capabilities.as_ref());
    true
}

async fn handle_heartbeat(
    state: &AppState,
    machine_id: &mut Option<String>,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let hb: Option<RunnerHello> = serde_json::from_value(params).ok();
    let mid = machine_id
        .clone()
        .or_else(|| hb.as_ref().map(|h| h.machine_id.clone()));
    let Some(mid) = mid else {
        return match id {
            Some(id) => {
                send_value(
                    out_tx,
                    &rpc_error(
                        &id,
                        "not_registered",
                        "runner.hello required before heartbeat",
                    ),
                )
                .await
            }
            None => true,
        };
    };

    let existing = state.store.get_machine(&mid).await.ok().flatten();
    let new_machine = NewMachine {
        id: mid.clone(),
        namespace: hb
            .as_ref()
            .and_then(|h| h.namespace.clone())
            .or_else(|| existing.as_ref().map(|m| m.namespace.clone())),
        name: existing.as_ref().and_then(|m| m.name.clone()),
        runner_version: hb
            .as_ref()
            .and_then(|h| h.runner_version.clone())
            .or_else(|| existing.as_ref().and_then(|m| m.runner_version.clone())),
        capabilities: hb
            .as_ref()
            .and_then(|h| h.capabilities.as_ref())
            .and_then(|capabilities| serde_json::to_value(capabilities).ok())
            .or_else(|| existing.as_ref().and_then(|m| m.capabilities.clone())),
        online: true,
    };
    if let Err(err) = state.store.upsert_machine(new_machine).await {
        tracing::warn!(error = %err, machine_id = %mid, "failed to upsert machine on heartbeat");
    }
    // A heartbeat may repeat the capabilities: keep what the routing handle
    // believes the runner can run in step with them.
    if let Some(agents) =
        crate::availability::advertised_agents(hb.as_ref().and_then(|h| h.capabilities.as_ref()))
    {
        let mut guard = state.runners.write().await;
        if let Some(handle) = guard.get_mut(&mid) {
            handle.agents = Some(agents);
        }
    }

    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    }
}

async fn handle_events(
    state: &AppState,
    machine_id: Option<&str>,
    namespace: Option<&str>,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    // S-17 / A-13: decode events one by one. A single structurally malformed
    // event (unknown shape, missing required field) is skipped and logged
    // instead of costing the whole batch; semantic validation below still
    // rejects a batch whose decoded events violate the M-11 rules.
    let Some(raw_events) = params.get("events").and_then(Value::as_array).cloned() else {
        let err = serde_json::from_value::<RunnerEventBatch>(params)
            .err()
            .map(|e| e.to_string())
            .unwrap_or_else(|| "invalid params: expected an `events` array".to_string());
        return match id {
            Some(id) => send_value(out_tx, &rpc_error(&id, "invalid_params", &err)).await,
            None => true,
        };
    };
    let mut decoded: Vec<BerryEvent> = Vec::with_capacity(raw_events.len());
    let mut skipped = 0usize;
    for (index, raw) in raw_events.into_iter().enumerate() {
        match serde_json::from_value::<BerryEvent>(raw) {
            Ok(event) => decoded.push(event),
            Err(err) => {
                skipped += 1;
                tracing::warn!(
                    event_index = index,
                    error = %err,
                    machine_id = machine_id.unwrap_or("-"),
                    "skipped malformed runner event in batch"
                );
            }
        }
    }
    if skipped > 0 {
        tracing::warn!(
            skipped,
            kept = decoded.len(),
            machine_id = machine_id.unwrap_or("-"),
            "runner.event batch contained malformed events (skipped per-event)"
        );
    }
    let mut batch = RunnerEventBatch { events: decoded };

    // M-11: batch-size and per-event validation before any DB access. The
    // whole batch is rejected (RPC error `too_large` / `invalid_params`) and
    // nothing is persisted on the first violation.
    if batch.events.len() > RUNNER_EVENT_MAX_BATCH {
        return respond_runner_error(
            out_tx,
            id,
            "too_large",
            &format!(
                "runner.event batch exceeds the {RUNNER_EVENT_MAX_BATCH}-event limit (got {})",
                batch.events.len()
            ),
        )
        .await;
    }
    for (index, event) in batch.events.iter().enumerate() {
        if let Err((code, message)) = validate_runner_event(event) {
            return respond_runner_error(out_tx, id, code, &format!("event[{index}]: {message}"))
                .await;
        }
    }

    // A correlation id is a grouping key the hub keeps; no reader takes it
    // by value. One too long for its column is kept in a form that fits
    // rather than costing the hub the event (`bound_correlation_id`).
    for event in &mut batch.events {
        if let Some(correlation_id) = &mut event.correlation_id
            && correlation_id.chars().count() > MAX_EVENT_ID_CHARS
        {
            *correlation_id = bound_correlation_id(correlation_id);
        }
    }

    // Pre-validate ownership for the whole batch before persisting anything
    // (M-03): the session must exist, `session.machine_id` must be `Some` and
    // equal the connection's machine id (a `None` machine is rejected), and
    // the connection's `runner.hello` namespace must equal the session
    // namespace. Any mismatch rejects the whole batch with
    // `hub.error{code:"session_not_owned"}`.
    let mut valid: Vec<(String, BerryEvent)> = Vec::new();
    let mut session_namespaces: HashMap<String, String> = HashMap::new();
    #[derive(Clone)]
    enum CachedSession {
        Found {
            machine_id: Option<String>,
            namespace: String,
        },
        Missing,
        Failed,
    }
    let mut session_cache: HashMap<String, CachedSession> = HashMap::new();
    for event in batch.events {
        let session_id = event.session_id.clone();
        let cached = match session_cache.entry(session_id.clone()) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.get().clone(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let looked_up = match state.store.get_session(&session_id).await {
                    Err(err) => {
                        tracing::warn!(error = %err, session_id = %session_id, "failed to look up session for event");
                        CachedSession::Failed
                    }
                    Ok(None) => CachedSession::Missing,
                    Ok(Some(session)) => CachedSession::Found {
                        machine_id: session.machine_id.clone(),
                        namespace: session.namespace.clone(),
                    },
                };
                entry.insert(looked_up).clone()
            }
        };
        match cached {
            CachedSession::Failed => {}
            CachedSession::Missing => {
                tracing::warn!(
                    session_id = %session_id,
                    event_id = %event.event_id,
                    "event for unknown session rejected"
                );
                let n = notification(
                    methods::HUB_ERROR,
                    json!({
                        "code": "session_not_owned",
                        "message": format!("session {session_id} not found"),
                        "sessionId": session_id,
                    }),
                );
                return send_value(out_tx, &n).await;
            }
            CachedSession::Found {
                machine_id: owner_machine,
                namespace: session_namespace,
            } => {
                let machine_match = match (machine_id, owner_machine.as_deref()) {
                    (Some(conn_machine), Some(owner)) => {
                        !owner.trim().is_empty() && owner == conn_machine
                    }
                    _ => false,
                };
                let namespace_match = match namespace {
                    Some(conn_namespace) => conn_namespace == session_namespace.as_str(),
                    None => false,
                };
                if !machine_match || !namespace_match {
                    tracing::warn!(
                        session_id = %session_id,
                        event_id = %event.event_id,
                        session_machine = ?owner_machine,
                        conn_machine = ?machine_id,
                        session_namespace = %session_namespace,
                        conn_namespace = ?namespace,
                        "event rejected: session not owned by this runner connection"
                    );
                    let message = if !machine_match {
                        format!("session {session_id} is not owned by this machine")
                    } else {
                        format!("runner namespace does not match session {session_id} namespace")
                    };
                    let n = notification(
                        methods::HUB_ERROR,
                        json!({
                            "code": "session_not_owned",
                            "message": message,
                            "sessionId": session_id,
                        }),
                    );
                    return send_value(out_tx, &n).await;
                }
                session_namespaces
                    .entry(session_id.clone())
                    .or_insert(session_namespace);
                valid.push((session_id, event));
            }
        }
    }

    // Mark events delivered while the runner is still replaying its offline
    // spool as `Origin::Replay` so live-ingestion-lag alerts measure live wire
    // latency (`live_ingest_lag`) instead of reconnect catch-up (`replay_lag`).
    let replaying_spool = if let Some(m) = machine_id {
        let conn_id = state.runners.read().await.get(m).map(|h| h.conn_id);
        conn_id.is_some_and(|cid| state.is_replaying_spool(cid))
    } else {
        false
    };
    if replaying_spool {
        for (_, event) in valid.iter_mut() {
            if matches!(event.origin, None | Some(berry_protocol::Origin::Live)) {
                event.origin = Some(berry_protocol::Origin::Replay);
            }
        }
    }

    // Inline tool-result images become files of the session before the event
    // is stored: the log, the state projection and the broadcast all name the
    // file (the bytes live in the blob store), so a transcript read is
    // idempotent and the state row never holds a megabyte of base64.
    for (session_id, event) in valid.iter_mut() {
        if crate::tool_images::event_holds_images(event) {
            let namespace = session_namespaces
                .get(session_id)
                .map(String::as_str)
                .unwrap_or("default");
            crate::tool_images::keep_for_event(state, namespace, session_id, event).await;
        }
    }

    // M-11: persist via `Store::append_events` — one transaction per session
    // group. Groups are built in first-appearance order and every event keeps
    // its original index so the observable post-persist work (broadcast,
    // message projection, notifier, active-turn events) still runs in the
    // original batch order exactly as before; within a session group the
    // original event order is preserved (seq allocation + dedup unchanged).
    struct EventGroup {
        session_id: String,
        events: Vec<BerryEvent>,
        original_indices: Vec<usize>,
    }
    let total_events = valid.len();
    let mut original_order: Vec<(usize, String)> = Vec::with_capacity(total_events);
    let mut groups: Vec<EventGroup> = Vec::new();
    let mut group_pos: HashMap<String, usize> = HashMap::new();
    for (index, (session_id, event)) in valid.into_iter().enumerate() {
        let group_index = match group_pos.get(&session_id) {
            Some(existing) => *existing,
            None => {
                let new_index = groups.len();
                groups.push(EventGroup {
                    session_id: session_id.clone(),
                    events: Vec::new(),
                    original_indices: Vec::new(),
                });
                group_pos.insert(session_id.clone(), new_index);
                new_index
            }
        };
        groups[group_index].events.push(event);
        groups[group_index].original_indices.push(index);
        original_order.push((index, session_id));
    }

    let mut outcomes: Vec<Option<AppendOutcome>> = (0..total_events).map(|_| None).collect();
    for group in groups {
        let error_indices = group.original_indices.clone();
        match state
            .store
            .append_events(&group.session_id, group.events)
            .await
        {
            Ok(results) => {
                for (index, outcome) in group.original_indices.into_iter().zip(results) {
                    outcomes[index] = Some(outcome);
                }
            }
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    session_id = %group.session_id,
                    events = error_indices.len(),
                    "failed to append event batch; session group dropped"
                );
            }
        }
    }

    let mut accepted: u64 = 0;
    let mut duplicates: u64 = 0;
    // Turn lifecycle events are applied to active-turn tracking (and may
    // dispatch the next queued prompt) after the runner.event response frame
    // is queued, so the runner sees its response before any new command.
    let mut turn_events: Vec<(String, BerryEvent)> = Vec::new();
    // `original_order` records (original index, session_id) in batch order;
    // look outcomes up by original index.
    for (index, session_id) in original_order {
        let Some(outcome) = outcomes[index].take() else {
            continue;
        };
        if outcome.deduplicated {
            duplicates += 1;
        } else {
            accepted += 1;
            broadcast_event(state, &session_id, &outcome.event).await;
            project_event(state, &session_id, &outcome.event).await;
            // Outbound notifications are best-effort and detached:
            // never block persistence, the runner response or the
            // active-turn transition below. Only newly accepted runner
            // events trigger; hub-generated queue events do not. A turn the
            // client itself asked to stop is told of nowhere, whichever the
            // sink — one decision for them all.
            let stopped_by_client =
                crate::queue::turn_stopped_by_client(state, &session_id, &outcome.event).await;
            if !stopped_by_client {
                if let Some(notifier) = &state.notifier {
                    notifier.notify_event_detached(&outcome.event);
                }
                // The same for the browsers to wake (Web Push): off the
                // event's path, and only what a hidden page is not told itself.
                crate::push::event_arrived(state, &outcome.event);
            }
            // The bots' ledger is told what a worker asks for: off the
            // event's path too.
            crate::bots::event_arrived(state, &session_id, &outcome.event);
            if matches!(outcome.event.payload, BerryEventPayload::TurnStarted { .. }) {
                // The prompt was taken: the conversation it carried is told.
                crate::session_ops::forget_seed(state, &session_id).await;
            }
            state.record_visible_progress(
                &session_id,
                &outcome.event.payload,
                outcome.event.timestamp,
            );
            match &outcome.event.payload {
                BerryEventPayload::TurnStarted { .. } | BerryEventPayload::TurnEnded { .. } => {
                    let kind = if matches!(
                        &outcome.event.payload,
                        BerryEventPayload::TurnStarted { .. }
                    ) {
                        "turn.started"
                    } else {
                        "turn.ended"
                    };
                    let namespace = session_namespaces
                        .get(&session_id)
                        .map(String::as_str)
                        .unwrap_or("default");
                    crate::activity::record_observation(
                        state,
                        namespace,
                        Some(&session_id),
                        None,
                        kind,
                        outcome.event.turn_id.as_deref(),
                        Some(json!({
                            "eventId": outcome.event.event_id,
                            "turnId": outcome.event.turn_id,
                        })),
                    )
                    .await;
                    let is_turn_end =
                        matches!(&outcome.event.payload, BerryEventPayload::TurnEnded { .. });
                    if is_turn_end {
                        // Wave 2 (G4/G5): advance persistent session_checkpoints
                        // asynchronously off the hot ingest path.
                        let cp_store = state.store.clone();
                        let cp_sid = session_id.clone();
                        tokio::spawn(async move {
                            if let Err(err) = cp_store.rebuild_session_checkpoint(&cp_sid).await {
                                tracing::debug!(
                                    session_id = %cp_sid,
                                    error = %err,
                                    "session checkpoint update skipped"
                                );
                            }
                        });
                    }
                    turn_events.push((session_id, outcome.event));
                }
                BerryEventPayload::MessageDelta { .. }
                | BerryEventPayload::ThinkingDelta { .. } => {
                    let namespace = session_namespaces
                        .get(&session_id)
                        .map(String::as_str)
                        .unwrap_or("default");
                    crate::queue::note_first_live_delta(
                        state,
                        namespace,
                        &session_id,
                        &outcome.event,
                    )
                    .await;
                }
                _ => {}
            }
        }
    }

    let result = json!({"accepted": accepted, "duplicates": duplicates});
    let keep = match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, result)).await,
        None => true,
    };
    if keep {
        crate::queue::handle_turn_end_transitions(state, &turn_events).await;
    }
    // A turn that ended settles what is waited on it — after the transition,
    // which notes the prompt as taken.
    for (session_id, event) in &turn_events {
        state.receipts.turn_arrived(state, session_id, event);
    }
    keep
}

/// Project durable message events into the `messages` table.
///
/// Assistant messages use the session's next monotonic projected-message seq
/// (`insert_message_next_seq`) — the same sequence space as user prompts —
/// not the runner event log `seq`: event seq restarts per epoch and advances
/// on every streamed delta/tool event, while the timeline `messages` table is
/// one per-session sequence ordered by insertion.
async fn project_event(state: &AppState, session_id: &str, event: &BerryEvent) {
    if let BerryEventPayload::MessageSettled {
        final_text,
        item_id,
        stream,
        ..
    } = &event.payload
    {
        // The row's id is the one the client core gives the live message: the
        // item's id, else the stream's — never an id of the hub's own, which
        // the live row could not match (the two would show as two messages).
        let id = item_id.clone().unwrap_or_else(|| stream.stream_id.clone());
        let msg = StoreNewMessage {
            id: id.clone(),
            session_id: session_id.to_string(),
            // Ignored by `insert_message_next_seq` (seq is allocated in the store
            // under the session row lock).
            seq: 0,
            local_id: None,
            role: Some("assistant".to_string()),
            content: json!({"type": "text", "text": final_text}),
            created_at: event.timestamp,
        };
        if let Err(err) = state.store.insert_message_next_seq(msg).await {
            tracing::warn!(error = %err, session_id = %session_id, "failed to project message");
        } else if let Some(event_seq) = event.seq
            && let Err(err) = state
                .store
                .set_message_event_seq(session_id, &id, event_seq)
                .await
        {
            tracing::warn!(error = %err, session_id = %session_id, "failed to place the answer on the timeline");
        }
    }
}

/// A told value as it is kept: trimmed, blank as nothing, and no longer than
/// `max` characters.
fn told(value: Option<&str>, max: usize) -> Result<Option<&str>, String> {
    let value = value.map(str::trim).filter(|value| !value.is_empty());
    if value.is_some_and(|value| value.chars().count() > max) {
        Err(format!("at most {max} characters"))
    } else {
        Ok(value)
    }
}

/// `runner.session.state`: what a runner tells the hub about a session it
/// runs (H-08, H-12) — the agent's own session id, and the reasoning effort a
/// turn really ran with when the agent could not be given the one asked for.
/// The hub keeps the id in the session's metadata under the key the old hub
/// used for that agent, so a session brought over from it resumes on the same
/// native session; the effort as the session's effort, so every picker shows
/// the level that took. It answers; a runner that asked with an id sends the
/// session's first message only once it has that answer. A runner speaks only
/// for the sessions of its own machine and namespace (M-03).
async fn handle_session_state(
    state: &AppState,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    machine_id: Option<&str>,
    namespace: Option<&str>,
    params: Value,
) -> bool {
    let invalid = |message: String| (id.clone(), message);
    let parsed: RunnerSessionStateParams = match serde_json::from_value(params) {
        Ok(parsed) => parsed,
        Err(err) => {
            let (id, message) = invalid(format!(
                "runner.session.state params are not shaped as expected: {err}"
            ));
            return respond_runner_error(out_tx, id, "invalid_params", &message).await;
        }
    };
    if parsed.session_id.trim().is_empty() || parsed.session_id.chars().count() > 128 {
        let (id, message) = invalid("sessionId must be 1-128 characters".to_string());
        return respond_runner_error(out_tx, id, "invalid_params", &message).await;
    }
    let (native, effort) = match (
        told(parsed.native_session_id.as_deref(), 256),
        told(parsed.reasoning_effort.as_deref(), 64),
    ) {
        (Ok(native), Ok(effort)) => (native, effort),
        (Err(message), _) | (_, Err(message)) => {
            let (id, message) = invalid(message);
            return respond_runner_error(out_tx, id, "invalid_params", &message).await;
        }
    };
    // Nothing told is nothing to keep: a notification passes, a request is
    // refused (a runner that asked waits for this answer).
    if native.is_none() && effort.is_none() {
        let (id, message) =
            invalid("nothing to keep: nativeSessionId or reasoningEffort".to_string());
        return respond_runner_error(out_tx, id, "invalid_params", &message).await;
    }
    let kept = async {
        let session = state
            .store
            .get_session(&parsed.session_id)
            .await
            .map_err(|err| ("store_error", err.to_string()))?
            .ok_or_else(|| ("session_not_found", "no such session".to_string()))?;
        if session.machine_id.as_deref() != machine_id
            || session.namespace != namespace.unwrap_or("default")
        {
            return Err((
                "session_not_yours",
                "the session is not this runner's to speak for".to_string(),
            ));
        }
        let mut key = None;
        if let Some(native) = native {
            let native_key =
                native_session_metadata_key(session.agent.as_deref().unwrap_or_default());
            state
                .store
                .set_session_native_id(
                    &session.id,
                    session.agent.as_deref().unwrap_or_default(),
                    Some(native),
                )
                .await
                .map_err(|err| ("store_error", err.to_string()))?
                .ok_or_else(|| ("session_not_found", "no such session".to_string()))?;
            key = Some(native_key);
        }
        if let Some(effort) = effort {
            state
                .store
                .set_session_effort(&session.id, Some(effort))
                .await
                .map_err(|err| ("store_error", err.to_string()))?
                .ok_or_else(|| ("session_not_found", "no such session".to_string()))?;
        }
        Ok::<Option<String>, (&'static str, String)>(key)
    }
    .await;
    match (kept, id) {
        (Ok(key), Some(id)) => {
            let mut answer = json!({"ok": true});
            if let Some(key) = &key {
                answer["key"] = json!(key);
            }
            send_value(out_tx, &rpc_result(&id, answer)).await
        }
        (Ok(_), None) => true,
        (Err((code, message)), id) => respond_runner_error(out_tx, id, code, &message).await,
    }
}

async fn handle_command_receipt(
    state: &AppState,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let receipt: RunnerCommandReceipt = match serde_json::from_value(params) {
        Ok(r) => r,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };
    // L-10: validate the receipt shape before touching the database.
    if !RECEIPT_STATES.contains(&receipt.state.as_str()) {
        return respond_runner_error(
            out_tx,
            id,
            "invalid_params",
            &format!(
                "invalid receipt state {:?}; expected one of {}",
                receipt.state,
                RECEIPT_STATES.join(", ")
            ),
        )
        .await;
    }
    if receipt.command_id.trim().is_empty()
        || receipt.command_id.chars().count() > MAX_COMMAND_ID_CHARS
    {
        return respond_runner_error(
            out_tx,
            id,
            "invalid_params",
            &format!("commandId must be 1-{MAX_COMMAND_ID_CHARS} characters"),
        )
        .await;
    }
    tracing::info!(
        command_id = %receipt.command_id,
        state = %receipt.state,
        "runner command receipt"
    );

    let meta = {
        let guard = state.commands.read().await;
        guard.get(&receipt.command_id).cloned()
    };
    // A command this process does not remember was sent before the hub last
    // started, by a turn that went on running across the restart (its runner
    // reports the receipt when the turn ends): the ledger row is there all
    // the same and gets its end state. L-10 still holds — an UPDATE creates
    // no row, so a command nobody ever sent leaves nothing behind.
    if meta.is_none() {
        tracing::info!(
            command_id = %receipt.command_id,
            state = %receipt.state,
            "receipt for a command sent before this hub started"
        );
    }
    // A prompt's `accepted` receipt says the runner received the command: its
    // message moves from `sent` to `dispatched` and the session row stops
    // waiting for a receipt (migrations 0022/0026).
    if receipt.state == "accepted"
        && let Err(err) = state
            .store
            .accept_dispatched_command(&receipt.command_id)
            .await
    {
        tracing::warn!(
            error = %err,
            command_id = %receipt.command_id,
            "failed to mark the accepted prompt dispatched"
        );
    }
    let error_json = receipt
        .error
        .as_ref()
        .and_then(|e| serde_json::to_string(e).ok());
    let now = now_ms();
    let res = sqlx::query(
        "UPDATE commands SET state = ?, error = ?, updated_at = ? WHERE command_id = ?",
    )
    .bind(&receipt.state)
    .bind(&error_json)
    .bind(now)
    .bind(&receipt.command_id)
    .execute(state.store.pool())
    .await;
    match res {
        Ok(result) if result.rows_affected() == 0 => {
            // A remembered command whose row is gone is worth a word; one sent
            // before this hub started (no row, or already in that state) is not.
            if let Some(meta) = meta {
                tracing::warn!(
                    command_id = %receipt.command_id,
                    session_id = ?meta.session_id,
                    kind = %meta.kind,
                    "command receipt did not match a commands row"
                );
            }
        }
        Ok(_) => {}
        Err(err) => tracing::warn!(error = %err, "failed to persist command receipt"),
    }

    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    }
}

#[cfg(test)]
mod correlation_tests {
    use super::*;

    #[test]
    fn a_long_correlation_id_is_kept_in_a_form_that_fits_and_still_tells_ids_apart() {
        let long = concat!(
            "subagent:2363fddf-e55d-4068-a173-466027a60c4c:call_6c1100db12b140aaafd2de296123f85d",
            "|fc_0d2e2359c0f56b7a016b33b92365b087d0b615e51b7b771f32d1c9e"
        );
        assert!(long.chars().count() > MAX_EVENT_ID_CHARS, "{long}");
        let bounded = bound_correlation_id(long);
        assert_eq!(bounded.chars().count(), MAX_EVENT_ID_CHARS);
        let head: String = long.chars().take(80).collect();
        assert!(bounded.starts_with(&head), "{bounded}");
        assert_eq!(
            bound_correlation_id(long),
            bounded,
            "the same id, the same form"
        );
        let twin = format!("{}0", &long[..long.len() - 1]);
        assert_ne!(
            bound_correlation_id(&twin),
            bounded,
            "ids that differ only at the end"
        );
    }
}
