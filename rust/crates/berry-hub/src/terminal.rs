//! Terminal / PTY channel: client WebSocket endpoint (`/ws/v1/terminal`),
//! the in-memory terminal registry and the hub side of the runner terminal
//! commands/notifications.
//!
//! Flow (protocol v1, parity E-09/E-10):
//! - client -> hub: `terminal.open` / `terminal.input` / `terminal.resize` /
//!   `terminal.close` (JSON `AnyFrame`s, `id` optional).
//! - hub -> client: `terminal.opened` / `terminal.output` / `terminal.exit` /
//!   `terminal.error` notifications. When a client request carries an `id`,
//!   the hub additionally replies with an RPC result (`{ok:true,...}`) or an
//!   RPC error alongside the terminal error notification.
//! - hub -> runner: `hub.command.terminal_open` / `_input` / `_resize` /
//!   `_close` (sent on the runner WS connection, `try_send` only).
//! - runner -> hub: `runner.terminal_output` / `runner.terminal_exit` /
//!   `runner.terminal_error`, forwarded to the owning client connection.
//!
//! Semantics:
//! - `terminal.open` authorizes the session for the caller (missing or
//!   other-namespace sessions both yield `terminal.error{session_not_found}`);
//!   the hub generates `term_...` when `terminalId` is omitted and rejects
//!   duplicate ids with `terminal_exists`. `terminal.opened` is sent as soon
//!   as the open command is queued to the runner (no runner ack is awaited);
//!   a later `runner.terminal_error` is forwarded and cleans the registry.
//! - `terminal.input` / `terminal.resize` / `terminal.close` only act on
//!   terminals the calling connection is attached to; anything else yields
//!   `terminal_not_found`. `terminal.close` removes the registry entry, asks
//!   the runner to kill the PTY (best effort) and immediately answers
//!   `terminal.exit{terminalId, exitCode:null, signal:null}`; a later
//!   `runner.terminal_exit` for the closed id is dropped.
//! - Buffer sizes: input payloads are standard base64 (RFC 4648, padded, no
//!   newlines) and capped at [`MAX_INPUT_BYTES`] raw bytes. The per-client
//!   outbound queue is [`CONNECTION_BUFFER`] frames; if it is full when output
//!   arrives the terminal is dropped (registry entry removed, runner told to
//!   close the PTY) instead of buffering without bound.
//! - A terminal belongs to the caller that opened it, not to one connection
//!   (E-10). The hub keeps what it wrote lately (a ring of
//!   [`SCROLLBACK_MAX_BYTES`]). When the page's connection drops the PTY stays,
//!   marked detached; `terminal.open{reattach:true}` from the same caller on
//!   the same session comes back to it — the most recently active detached
//!   one — answers `terminal.opened{reattached:true}` and replays the ring as
//!   `terminal.output`. A terminal another page is attached to is never handed
//!   out. Nothing to come back to: a new terminal, as without the flag. Ids
//!   stay server-generated: a page never names the terminal it comes back to.
//! - Runner disconnect: every terminal opened on that runner connection is
//!   removed from the registry and its client receives
//!   `terminal.exit{terminalId, exitCode:null, signal:null}`.
//! - Client disconnect: the connection is detached from its terminals; the
//!   PTYs stay for a page that comes back, and are closed by the sweeper
//!   after `BERRY_TERMINAL_DETACHED_TIMEOUT_MS` (10 minutes) if none does.

use std::collections::{HashMap, VecDeque};
use std::sync::MutexGuard;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use berry_protocol::{
    AnyFrame, RunnerTerminalError, RunnerTerminalExit, RunnerTerminalOpenParams,
    RunnerTerminalOutput, TerminalCloseParams, TerminalError, TerminalExit, TerminalInputParams,
    TerminalOpenParams, TerminalOpened, TerminalOutput, TerminalResizeParams, methods,
};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::auth::{Caller, bearer_from_headers, resolve_caller};
use crate::http::session_cwd;
use crate::state::{AppState, CONNECTION_BUFFER, now_ms};
use crate::ws_util::{notification, rpc_error, rpc_result, send_value, with_ws_limits};

/// Maximum raw bytes accepted in one `terminal.input` frame (decoded).
pub const MAX_INPUT_BYTES: usize = 64 * 1024;
/// Maximum base64 length accepted in one `terminal.input` frame.
pub const MAX_INPUT_BASE64_LEN: usize = MAX_INPUT_BYTES.div_ceil(3) * 4 + 4;
/// How much of a terminal's output the hub keeps for a page that comes back
/// to it (a ring: the oldest bytes go first).
pub const SCROLLBACK_MAX_BYTES: usize = 256 * 1024;
/// Raw bytes in one replayed `terminal.output` frame (the runner sends up to
/// 16 KiB; 12 KiB base64 is exactly 16 KiB).
const REPLAY_CHUNK_BYTES: usize = 12 * 1024;

/// A page connection attached to a terminal, with its outgoing queue.
#[derive(Clone)]
pub struct AttachedClient {
    pub conn_id: u64,
    pub tx: mpsc::Sender<String>,
}

/// Registry entry for one live terminal.
#[derive(Clone)]
pub struct TerminalHandle {
    pub session_id: String,
    pub machine_id: String,
    /// Runner connection that owns the PTY process (used to clean up exactly
    /// this connection's terminals when it disconnects or is replaced).
    pub runner_conn_id: u64,
    /// The caller that opened it ([`principal_of`]): only it comes back to it.
    pub owner: String,
    pub cols: u16,
    pub rows: u16,
    pub shell: Option<String>,
    /// The page connections attached now (any of them may write, resize, close).
    pub attachers: Vec<AttachedClient>,
    pub running: bool,
    /// Since when no page is attached (`None` while someone is).
    pub detached_at_ms: Option<i64>,
    /// What the terminal wrote lately, oldest first, for a page that comes back.
    pub scrollback: VecDeque<u8>,
    /// Wall-clock ms of the last activity (open / input / resize / output);
    /// the idle sweeper closes terminals whose `now - last_activity_ms`
    /// reaches `BERRY_TERMINAL_IDLE_TIMEOUT_MS` (M-05).
    pub last_activity_ms: i64,
}

fn lock_terminals(state: &AppState) -> MutexGuard<'_, HashMap<String, TerminalHandle>> {
    state
        .terminals
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Who a caller is, for "the same one comes back": the admin token, or a user
/// (any of whose tokens will do — one that was refreshed included).
fn principal_of(caller: &Caller) -> String {
    match caller {
        Caller::Admin => "admin".to_string(),
        Caller::User { user_id, .. } => format!("user:{user_id}"),
    }
}

impl TerminalHandle {
    fn is_attached(&self, conn_id: u64) -> bool {
        self.attachers
            .iter()
            .any(|client| client.conn_id == conn_id)
    }

    /// Hand one frame to every attached page. A page whose queue is full or
    /// gone is detached — its terminal stays for when it comes back.
    fn fan_out(&mut self, text: &str) {
        self.attachers
            .retain(|client| client.tx.try_send(text.to_string()).is_ok());
        self.note_detached();
    }

    /// Mark the terminal detached when the last page left it.
    fn note_detached(&mut self) {
        if self.attachers.is_empty() && self.detached_at_ms.is_none() {
            self.detached_at_ms = Some(now_ms());
        }
    }

    /// Keep output for a page that comes back: the ring never grows past
    /// [`SCROLLBACK_MAX_BYTES`], the oldest bytes go first.
    fn remember(&mut self, bytes: &[u8]) {
        self.scrollback.extend(bytes);
        let over = self.scrollback.len().saturating_sub(SCROLLBACK_MAX_BYTES);
        if over > 0 {
            self.scrollback.drain(..over);
        }
    }
}

fn serialize_notification<T: Serialize>(method: &str, params: T) -> Option<String> {
    let value = serde_json::to_value(params).ok()?;
    serde_json::to_string(&notification(method, value)).ok()
}

async fn send_notification<T: Serialize>(
    out_tx: &mpsc::Sender<String>,
    method: &str,
    params: T,
) -> bool {
    let value = match serde_json::to_value(params) {
        Ok(v) => v,
        Err(err) => {
            tracing::warn!(error = %err, method, "failed to serialize terminal notification");
            return true;
        }
    };
    send_value(out_tx, &notification(method, value)).await
}

async fn send_ack(out_tx: &mpsc::Sender<String>, id: Option<String>, result: Value) -> bool {
    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, result)).await,
        None => true,
    }
}

/// Send `terminal.error` and (when the request carried an `id`) a matching RPC
/// error response.
async fn send_terminal_error(
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    terminal_id: Option<&str>,
    code: &str,
    message: &str,
) -> bool {
    let err = TerminalError {
        terminal_id: terminal_id.map(str::to_string),
        code: code.to_string(),
        message: message.to_string(),
    };
    let keep = send_notification(out_tx, methods::TERMINAL_ERROR, err).await;
    match id {
        Some(id) if keep => send_value(out_tx, &rpc_error(&id, code, message)).await,
        _ => keep,
    }
}

fn raw_terminal_id(params: &Value) -> Option<String> {
    params
        .get("terminalId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// `GET /ws/v1/terminal?token=<client token>&sessionId=<session id>`.
///
/// Auth accepts `Authorization: Bearer <token>` or `?token=`; invalid or
/// missing tokens are rejected with 401 before the upgrade. `sessionId` in
/// the query string is optional and informational: the authoritative session
/// is the one carried by each `terminal.open` frame.
pub async fn terminal_ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let caller = if let Some(ticket) = query
        .get("ticket")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        match state.consume_stream_ticket(ticket, "/ws/v1/terminal", None) {
            Ok(caller) => caller,
            Err(err) => return err.into_response(),
        }
    } else {
        let header_token = bearer_from_headers(&headers);
        let query_token = query
            .get("token")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if header_token.is_none()
            && query_token.is_some()
            && let Err(err) = crate::http_guard::enforce_query_token("terminal-ws")
        {
            return err.into_response();
        }
        let token = header_token.or(query_token);
        // No agent tool token (`session-tools`, `bot-tools`, `worker-tools`) may open a host PTY.
        match resolve_caller(&state, token.as_deref()).await {
            Ok(caller) => match crate::auth::refuse_tool_tokens(caller) {
                Ok(caller) => caller,
                Err(err) => return err.into_response(),
            },
            Err(err) => return err.into_response(),
        }
    };
    let conn_id = state.next_conn_id();
    with_ws_limits(ws)
        .on_upgrade(move |socket| handle_terminal_socket(state, caller, conn_id, socket))
}

async fn handle_terminal_socket(state: AppState, caller: Caller, conn_id: u64, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(CONNECTION_BUFFER);
    let mut writer_shutdown = state.shutdown.subscribe();
    let write_wait = Duration::from_millis(state.config.socket_write_wait_ms.max(1));
    // Every frame goes out with a bound (`socket_write_wait_ms`):
    // a terminal that stopped reading does not hold this task, and so does
    // not hold what waits on the queue it drains — the loop below included.
    let mut writer = tokio::spawn(async move {
        while !*writer_shutdown.borrow() {
            tokio::select! {
                biased;
                _ = writer_shutdown.changed() => {}
                text = out_rx.recv() => match text {
                    Some(text) => {
                        if crate::ws_util::send_on_socket(
                            &mut sink,
                            Message::Text(text.into()),
                            write_wait,
                        )
                        .await
                        .is_err()
                        {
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

    let mut app_shutdown = state.shutdown.subscribe();
    let mut graceful_shutdown = *app_shutdown.borrow();

    while !graceful_shutdown {
        let incoming = tokio::select! {
            biased;
            _ = app_shutdown.changed() => {
                graceful_shutdown = true;
                break;
            }
            // The writer ended: the socket failed, or the terminal stopped
            // taking frames off it. The connection is over.
            _ = &mut writer => break,
            incoming = stream.next() => incoming,
        };
        let Some(incoming) = incoming else {
            break;
        };
        let msg = match incoming {
            Ok(m) => m,
            Err(_) => break,
        };
        match msg {
            Message::Text(text) => {
                if !handle_frame(&state, &caller, conn_id, &out_tx, text.as_str()).await {
                    break;
                }
            }
            Message::Binary(_) => {}
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }

    detach_client(&state, conn_id);
    drop(out_tx);
    if graceful_shutdown {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(1), writer).await;
    } else {
        writer.abort();
    }
}

async fn handle_frame(
    state: &AppState,
    caller: &Caller,
    conn_id: u64,
    out_tx: &mpsc::Sender<String>,
    text: &str,
) -> bool {
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(err) => {
            return send_terminal_error(out_tx, None, None, "invalid_frame", &err.to_string())
                .await;
        }
    };
    let Some(method) = frame.method.clone() else {
        // Response frames (or malformed id-only frames) are not meaningful on
        // the terminal channel; ignore them.
        return true;
    };
    let id = frame.id.clone();
    let params = frame.params.clone().unwrap_or(Value::Null);

    match method.as_str() {
        methods::TERMINAL_OPEN => handle_open(state, caller, conn_id, out_tx, id, params).await,
        methods::TERMINAL_INPUT => handle_input(state, conn_id, out_tx, id, params).await,
        methods::TERMINAL_RESIZE => handle_resize(state, conn_id, out_tx, id, params).await,
        methods::TERMINAL_CLOSE => handle_close(state, conn_id, out_tx, id, params).await,
        other => {
            tracing::debug!(method = %other, "unknown terminal method");
            match id {
                Some(id) => {
                    send_value(
                        out_tx,
                        &rpc_error(&id, "method_not_found", &format!("unknown method {other}")),
                    )
                    .await
                }
                None => true,
            }
        }
    }
}

async fn handle_open(
    state: &AppState,
    caller: &Caller,
    conn_id: u64,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    // H-01 / L-06: terminal ids are always server-generated with a random
    // suffix; any client-supplied `terminalId` is ignored (no client-chosen
    // ids, no existence oracle / pre-claiming).
    let tid = state.gen_id("term");
    let p: TerminalOpenParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return send_terminal_error(
                out_tx,
                id,
                Some(&tid),
                "invalid_frame",
                &format!("invalid terminal.open params: {err}"),
            )
            .await;
        }
    };
    if p.session_id.trim().is_empty() || p.cols == 0 || p.rows == 0 {
        return send_terminal_error(
            out_tx,
            id,
            Some(&tid),
            "invalid_frame",
            "terminal.open requires sessionId, cols >= 1 and rows >= 1",
        )
        .await;
    }

    // Authorize the session: missing and other-namespace sessions are
    // reported identically as `session_not_found`.
    let session = match state.store.get_session(&p.session_id).await {
        Ok(Some(session)) if caller.can_access_session(&session) => session,
        Ok(_) => {
            return send_terminal_error(
                out_tx,
                id,
                Some(&tid),
                "session_not_found",
                &format!("session {} not found", p.session_id),
            )
            .await;
        }
        Err(err) => {
            tracing::warn!(error = %err, session_id = %p.session_id, "failed to look up session for terminal.open");
            return send_terminal_error(
                out_tx,
                id,
                Some(&tid),
                "internal_error",
                "failed to look up session",
            )
            .await;
        }
    };

    // M-03: runner lookup validates `session.machine_id`, an online runner,
    // and runner namespace == session namespace (all failures map to
    // `runner_unavailable`).
    // PTYs never migrate across A/B generations and do not count toward the
    // retiring generation's drain: a newly opened terminal always belongs to
    // the active generation (`P12`).
    let (machine_id, runner) =
        match crate::runner_route::active_runner_for_session(state, &session).await {
            Ok(found) => found,
            Err(err) => {
                return send_terminal_error(out_tx, id, Some(&tid), &err.code, &err.message).await;
            }
        };

    // E-10: the page asks for the terminal it left on this session. Only a
    // detached one of the same caller is handed back — never one another page
    // is using — the most recently active first; it keeps its id.
    if p.reattach {
        let found = {
            let mut map = lock_terminals(state);
            let per_conn = map.values().filter(|h| h.is_attached(conn_id)).count() as u64;
            if per_conn >= state.config.terminal_max_per_conn {
                None
            } else {
                let principal = principal_of(caller);
                let candidate = map
                    .iter()
                    .filter(|(_, h)| {
                        h.running
                            && h.session_id == p.session_id
                            && h.owner == principal
                            && h.detached_at_ms.is_some()
                    })
                    .max_by_key(|(_, h)| h.last_activity_ms)
                    .map(|(id, _)| id.clone());
                candidate.and_then(|id| {
                    let handle = map.get_mut(&id)?;
                    handle.attachers.push(AttachedClient {
                        conn_id,
                        tx: out_tx.clone(),
                    });
                    handle.detached_at_ms = None;
                    handle.last_activity_ms = now_ms();
                    handle.cols = p.cols;
                    handle.rows = p.rows;
                    Some((id, handle.clone()))
                })
            }
        };
        if let Some((existing, mut handle)) = found {
            tracing::info!(
                terminal_id = %existing,
                session_id = %p.session_id,
                replayed = handle.scrollback.len(),
                "terminal.open reattached"
            );
            let opened = TerminalOpened {
                terminal_id: existing.clone(),
                session_id: p.session_id.clone(),
                cols: p.cols,
                rows: p.rows,
                shell: handle.shell.clone(),
                reattached: true,
            };
            if !send_notification(out_tx, methods::TERMINAL_OPENED, opened).await {
                return false;
            }
            // The PTY takes the page's size again.
            if let Some(frame) = serialize_notification(
                methods::HUB_COMMAND_TERMINAL_RESIZE,
                TerminalResizeParams {
                    terminal_id: existing.clone(),
                    cols: p.cols,
                    rows: p.rows,
                },
            ) {
                let _ =
                    send_to_runner(state, &handle.machine_id, handle.runner_conn_id, frame).await;
            }
            for chunk in handle
                .scrollback
                .make_contiguous()
                .chunks(REPLAY_CHUNK_BYTES)
            {
                let out = TerminalOutput {
                    terminal_id: existing.clone(),
                    data: STANDARD.encode(chunk),
                };
                if !send_notification(out_tx, methods::TERMINAL_OUTPUT, out).await {
                    return false;
                }
            }
            return send_ack(
                out_tx,
                id,
                json!({"ok": true, "terminalId": existing, "reattached": true}),
            )
            .await;
        }
        // Nothing to come back to: a new terminal, as without the flag.
    }

    // H-01: server chooses the shell (optional fixed `BERRY_TERMINAL_SHELL`,
    // else `None` so the runner falls back to its own `$SHELL`/`/bin/sh`) and
    // the cwd (the session's configured cwd; client-supplied values ignored).
    let shell = state.config.terminal_shell.clone();
    let cwd = session_cwd(&session);
    tracing::info!(
        terminal_id = %tid,
        session_id = %p.session_id,
        machine_id = %machine_id,
        namespace = %session.namespace,
        shell = ?shell,
        cwd = ?cwd,
        "terminal.open"
    );

    let opened_at = now_ms();
    let handle = TerminalHandle {
        session_id: p.session_id.clone(),
        machine_id: machine_id.clone(),
        runner_conn_id: runner.conn_id,
        owner: principal_of(caller),
        cols: p.cols,
        rows: p.rows,
        shell: shell.clone(),
        attachers: vec![AttachedClient {
            conn_id,
            tx: out_tx.clone(),
        }],
        running: true,
        detached_at_ms: None,
        scrollback: VecDeque::new(),
        last_activity_ms: opened_at,
    };
    // M-05: enforce the per-connection / per-session / per-machine terminal
    // caps and register the handle atomically under the registry lock, so
    // concurrent opens cannot overshoot a limit. Over-limit opens never send
    // `hub.command.terminal_open` to the runner.
    let refusal = {
        let mut map = lock_terminals(state);
        if map.contains_key(&tid) {
            Some(("terminal_exists", format!("terminal {tid} already exists")))
        } else {
            let per_conn = map.values().filter(|h| h.is_attached(conn_id)).count() as u64;
            let per_session = map
                .values()
                .filter(|h| h.session_id == p.session_id)
                .count() as u64;
            let per_machine = map.values().filter(|h| h.machine_id == machine_id).count() as u64;
            if per_conn >= state.config.terminal_max_per_conn {
                Some((
                    "too_many_terminals",
                    format!(
                        "terminal limit reached: at most {} terminals per connection",
                        state.config.terminal_max_per_conn
                    ),
                ))
            } else if per_session >= state.config.terminal_max_per_session {
                Some((
                    "too_many_terminals",
                    format!(
                        "terminal limit reached: at most {} terminals per session",
                        state.config.terminal_max_per_session
                    ),
                ))
            } else if per_machine >= state.config.terminal_max_per_machine {
                Some((
                    "too_many_terminals",
                    format!(
                        "terminal limit reached: at most {} terminals per machine",
                        state.config.terminal_max_per_machine
                    ),
                ))
            } else {
                map.insert(tid.clone(), handle);
                None
            }
        }
    };
    if let Some((code, message)) = refusal {
        return send_terminal_error(out_tx, id, Some(&tid), code, &message).await;
    }

    let open_params = RunnerTerminalOpenParams {
        terminal_id: tid.clone(),
        session_id: p.session_id.clone(),
        cols: p.cols,
        rows: p.rows,
        cwd,
        shell: shell.clone(),
    };
    let sent = match serialize_notification(methods::HUB_COMMAND_TERMINAL_OPEN, open_params) {
        Some(text) => match runner.tx.try_send(text) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) | Err(mpsc::error::TrySendError::Closed(_)) => {
                false
            }
        },
        None => false,
    };
    if !sent {
        lock_terminals(state).remove(&tid);
        return send_terminal_error(
            out_tx,
            id,
            Some(&tid),
            "runner_unavailable",
            "runner connection is not accepting commands",
        )
        .await;
    }

    let opened = TerminalOpened {
        terminal_id: tid.clone(),
        session_id: p.session_id.clone(),
        cols: p.cols,
        rows: p.rows,
        shell,
        reattached: false,
    };
    if !send_notification(out_tx, methods::TERMINAL_OPENED, opened).await {
        return false;
    }
    send_ack(out_tx, id, json!({"ok": true, "terminalId": tid})).await
}

/// Snapshot `(machineId, runnerConnId)` for a terminal `conn_id` is attached
/// to and bump its `last_activity_ms` (M-05 idle tracking on input / resize).
fn touch_owned_terminal(
    state: &AppState,
    conn_id: u64,
    terminal_id: &str,
) -> Option<(String, u64)> {
    let mut map = lock_terminals(state);
    let handle = map.get_mut(terminal_id)?;
    if !handle.is_attached(conn_id) {
        return None;
    }
    handle.last_activity_ms = now_ms();
    Some((handle.machine_id.clone(), handle.runner_conn_id))
}

async fn send_to_runner(
    state: &AppState,
    machine_id: &str,
    runner_conn_id: u64,
    frame: String,
) -> Result<(), (&'static str, String)> {
    let sender = {
        let active = state
            .runners
            .read()
            .await
            .get(machine_id)
            .filter(|h| h.conn_id == runner_conn_id)
            .map(|h| h.tx.clone());
        if active.is_some() {
            active
        } else {
            let draining = state
                .draining_runners
                .read()
                .await
                .get(machine_id)
                .and_then(|list| {
                    list.iter()
                        .find(|h| h.conn_id == runner_conn_id)
                        .map(|h| h.tx.clone())
                });
            if draining.is_some() {
                draining
            } else {
                state
                    .candidate_runners
                    .read()
                    .await
                    .get(machine_id)
                    .filter(|h| h.conn_id == runner_conn_id)
                    .map(|h| h.tx.clone())
            }
        }
    };
    let Some(sender) = sender else {
        return Err(("runner_unavailable", "runner connection is offline".into()));
    };
    match sender.try_send(frame) {
        Ok(()) => Ok(()),
        Err(mpsc::error::TrySendError::Full(_)) | Err(mpsc::error::TrySendError::Closed(_)) => {
            Err((
                "runner_unavailable",
                "runner connection is not accepting commands".into(),
            ))
        }
    }
}

async fn handle_input(
    state: &AppState,
    conn_id: u64,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let raw_tid = raw_terminal_id(&params);
    let p: TerminalInputParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return send_terminal_error(
                out_tx,
                id,
                raw_tid.as_deref(),
                "invalid_frame",
                &format!("invalid terminal.input params: {err}"),
            )
            .await;
        }
    };
    if p.terminal_id.trim().is_empty() {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "invalid_frame",
            "terminal.input requires terminalId",
        )
        .await;
    }
    if p.data.len() > MAX_INPUT_BASE64_LEN {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "invalid_frame",
            "terminal.input data too large",
        )
        .await;
    }
    match STANDARD.decode(p.data.as_bytes()) {
        Ok(bytes) if bytes.len() <= MAX_INPUT_BYTES => {}
        Ok(_) => {
            return send_terminal_error(
                out_tx,
                id,
                Some(&p.terminal_id),
                "invalid_frame",
                "terminal.input data too large",
            )
            .await;
        }
        Err(err) => {
            return send_terminal_error(
                out_tx,
                id,
                Some(&p.terminal_id),
                "invalid_frame",
                &format!("terminal.input data must be base64: {err}"),
            )
            .await;
        }
    }

    let Some((machine_id, runner_conn_id)) = touch_owned_terminal(state, conn_id, &p.terminal_id)
    else {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "terminal_not_found",
            &format!("terminal {} not found", p.terminal_id),
        )
        .await;
    };
    let forward = TerminalInputParams {
        terminal_id: p.terminal_id.clone(),
        data: p.data,
    };
    let Some(frame) = serialize_notification(methods::HUB_COMMAND_TERMINAL_INPUT, forward) else {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "internal_error",
            "failed to serialize command",
        )
        .await;
    };
    match send_to_runner(state, &machine_id, runner_conn_id, frame).await {
        Ok(()) => send_ack(out_tx, id, json!({"ok": true})).await,
        Err((code, message)) => {
            // The runner connection is gone or saturated: the PTY is no longer
            // reachable, so drop the registry entry.
            lock_terminals(state).remove(&p.terminal_id);
            send_terminal_error(out_tx, id, Some(&p.terminal_id), code, &message).await
        }
    }
}

async fn handle_resize(
    state: &AppState,
    conn_id: u64,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let raw_tid = raw_terminal_id(&params);
    let p: TerminalResizeParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return send_terminal_error(
                out_tx,
                id,
                raw_tid.as_deref(),
                "invalid_frame",
                &format!("invalid terminal.resize params: {err}"),
            )
            .await;
        }
    };
    if p.terminal_id.trim().is_empty() || p.cols == 0 || p.rows == 0 {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "invalid_frame",
            "terminal.resize requires terminalId, cols >= 1 and rows >= 1",
        )
        .await;
    }
    let Some((machine_id, runner_conn_id)) = touch_owned_terminal(state, conn_id, &p.terminal_id)
    else {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "terminal_not_found",
            &format!("terminal {} not found", p.terminal_id),
        )
        .await;
    };
    {
        let mut map = lock_terminals(state);
        if let Some(handle) = map.get_mut(&p.terminal_id)
            && handle.is_attached(conn_id)
        {
            handle.cols = p.cols;
            handle.rows = p.rows;
        }
    }
    let forward = TerminalResizeParams {
        terminal_id: p.terminal_id.clone(),
        cols: p.cols,
        rows: p.rows,
    };
    let Some(frame) = serialize_notification(methods::HUB_COMMAND_TERMINAL_RESIZE, forward) else {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "internal_error",
            "failed to serialize command",
        )
        .await;
    };
    match send_to_runner(state, &machine_id, runner_conn_id, frame).await {
        Ok(()) => send_ack(out_tx, id, json!({"ok": true})).await,
        Err((code, message)) => {
            lock_terminals(state).remove(&p.terminal_id);
            send_terminal_error(out_tx, id, Some(&p.terminal_id), code, &message).await
        }
    }
}

async fn handle_close(
    state: &AppState,
    conn_id: u64,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let raw_tid = raw_terminal_id(&params);
    let p: TerminalCloseParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return send_terminal_error(
                out_tx,
                id,
                raw_tid.as_deref(),
                "invalid_frame",
                &format!("invalid terminal.close params: {err}"),
            )
            .await;
        }
    };
    if p.terminal_id.trim().is_empty() {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "invalid_frame",
            "terminal.close requires terminalId",
        )
        .await;
    }
    let removed = {
        let mut map = lock_terminals(state);
        let attached = map
            .get(&p.terminal_id)
            .map(|h| h.is_attached(conn_id))
            .unwrap_or(false);
        if attached {
            map.remove(&p.terminal_id)
        } else {
            None
        }
    };
    let Some(handle) = removed else {
        return send_terminal_error(
            out_tx,
            id,
            Some(&p.terminal_id),
            "terminal_not_found",
            &format!("terminal {} not found", p.terminal_id),
        )
        .await;
    };
    // Ask the runner to kill the PTY (best effort): the hub already treats the
    // terminal as closed and a late `runner.terminal_exit` is dropped.
    if let Some(frame) = serialize_notification(
        methods::HUB_COMMAND_TERMINAL_CLOSE,
        TerminalCloseParams {
            terminal_id: p.terminal_id.clone(),
        },
    ) {
        let _ = send_to_runner(state, &handle.machine_id, handle.runner_conn_id, frame).await;
    }
    // The other pages on this terminal learn it is over too.
    let mut closed = handle;
    if let Some(text) = serialize_notification(
        methods::TERMINAL_EXIT,
        TerminalExit {
            terminal_id: p.terminal_id.clone(),
            exit_code: None,
            signal: None,
            reason: None,
        },
    ) {
        closed.fan_out(&text);
    }
    let exit = TerminalExit {
        terminal_id: p.terminal_id.clone(),
        exit_code: None,
        signal: None,
        reason: None,
    };
    if !send_notification(out_tx, methods::TERMINAL_EXIT, exit).await {
        return false;
    }
    send_ack(out_tx, id, json!({"ok": true})).await
}

/// Remove a registry entry only when it still belongs to `machine_id`;
/// returns the removed handle.
fn remove_owned_terminal(
    state: &AppState,
    terminal_id: &str,
    machine_id: &str,
) -> Option<TerminalHandle> {
    let mut map = lock_terminals(state);
    let owned = map
        .get(terminal_id)
        .map(|h| h.machine_id == machine_id)
        .unwrap_or(false);
    if owned { map.remove(terminal_id) } else { None }
}

fn send_runner_close(runner_out_tx: &mpsc::Sender<String>, terminal_id: &str) {
    if let Some(frame) = serialize_notification(
        methods::HUB_COMMAND_TERMINAL_CLOSE,
        TerminalCloseParams {
            terminal_id: terminal_id.to_string(),
        },
    ) {
        let _ = runner_out_tx.try_send(frame);
    }
}

async fn ack_runner_notification(out_tx: &mpsc::Sender<String>, id: Option<String>) -> bool {
    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    }
}

async fn invalid_runner_params(
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    err: &serde_json::Error,
) -> bool {
    match id {
        Some(id) => send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await,
        None => true,
    }
}

/// `runner.terminal_output` (runner -> hub): forward as `terminal.output` to
/// the owning client connection. Output for an unknown/closed terminal is
/// dropped and the runner is told to close the PTY so it cannot leak.
pub async fn handle_runner_terminal_output(
    state: &AppState,
    machine_id: Option<&str>,
    runner_out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let p: RunnerTerminalOutput = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => return invalid_runner_params(runner_out_tx, id, &err).await,
    };
    let Some(machine_id) = machine_id else {
        tracing::warn!(terminal_id = %p.terminal_id, "runner.terminal_output before runner.hello dropped");
        return ack_runner_notification(runner_out_tx, id).await;
    };
    let known = {
        let mut map = lock_terminals(state);
        match map.get_mut(&p.terminal_id) {
            Some(handle) if handle.machine_id == machine_id => {
                // Output counts as activity so active terminals are not reaped.
                handle.last_activity_ms = now_ms();
                // Kept for a page that comes back, then handed to the pages
                // attached now. A page whose queue is full is detached (its
                // connection is stalled); the PTY is not killed for it.
                match STANDARD.decode(p.data.as_bytes()) {
                    Ok(bytes) => handle.remember(&bytes),
                    Err(err) => tracing::debug!(
                        terminal_id = %p.terminal_id,
                        error = %err,
                        "terminal.output that is not base64 is not kept"
                    ),
                }
                if let Some(out) = serialize_notification(
                    methods::TERMINAL_OUTPUT,
                    TerminalOutput {
                        terminal_id: p.terminal_id.clone(),
                        data: p.data.clone(),
                    },
                ) {
                    handle.fan_out(&out);
                }
                true
            }
            Some(handle) => {
                tracing::warn!(
                    terminal_id = %p.terminal_id,
                    owner = %handle.machine_id,
                    sender = %machine_id,
                    "runner.terminal_output from non-owning machine dropped"
                );
                false
            }
            None => false,
        }
    };
    if !known {
        tracing::debug!(terminal_id = %p.terminal_id, "terminal.output for unknown terminal dropped");
        send_runner_close(runner_out_tx, &p.terminal_id);
    }
    ack_runner_notification(runner_out_tx, id).await
}

/// `runner.terminal_exit` (runner -> hub): remove the registry entry and
/// forward `terminal.exit` to the client.
pub async fn handle_runner_terminal_exit(
    state: &AppState,
    machine_id: Option<&str>,
    runner_out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let p: RunnerTerminalExit = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => return invalid_runner_params(runner_out_tx, id, &err).await,
    };
    if let Some(machine_id) = machine_id
        && let Some(mut handle) = remove_owned_terminal(state, &p.terminal_id, machine_id)
    {
        let exit = TerminalExit {
            terminal_id: p.terminal_id.clone(),
            exit_code: p.exit_code,
            signal: p.signal,
            reason: None,
        };
        if let Some(text) = serialize_notification(methods::TERMINAL_EXIT, exit) {
            handle.fan_out(&text);
        }
    }
    ack_runner_notification(runner_out_tx, id).await
}

/// `runner.terminal_error` (runner -> hub): remove the registry entry and
/// forward `terminal.error{code:"terminal_failed"}` to the client.
pub async fn handle_runner_terminal_error(
    state: &AppState,
    machine_id: Option<&str>,
    runner_out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let p: RunnerTerminalError = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => return invalid_runner_params(runner_out_tx, id, &err).await,
    };
    if let Some(machine_id) = machine_id
        && let Some(mut handle) = remove_owned_terminal(state, &p.terminal_id, machine_id)
    {
        let err = TerminalError {
            terminal_id: Some(p.terminal_id.clone()),
            code: "terminal_failed".to_string(),
            message: p.message,
        };
        if let Some(text) = serialize_notification(methods::TERMINAL_ERROR, err) {
            handle.fan_out(&text);
        }
    }
    ack_runner_notification(runner_out_tx, id).await
}

/// Remove all terminals opened on the given runner connection and synthesize
/// `terminal.exit` (no exit code) for each client.
pub fn cleanup_runner_terminals(state: &AppState, runner_conn_id: u64) {
    cleanup_runner_terminals_with_reason(state, runner_conn_id, None);
}

/// Clean up PTYs on an A/B cutover: clients get `terminal.exit` with
/// `reason="runtime_upgraded"` and reattach to the new active generation.
pub fn cleanup_runner_terminals_for_upgrade(state: &AppState, runner_conn_id: u64) {
    cleanup_runner_terminals_with_reason(state, runner_conn_id, Some("runtime_upgraded"));
}

fn cleanup_runner_terminals_with_reason(
    state: &AppState,
    runner_conn_id: u64,
    reason: Option<&str>,
) {
    let removed: Vec<(String, TerminalHandle)> = {
        let mut map = lock_terminals(state);
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, handle)| handle.runner_conn_id == runner_conn_id)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| map.remove(&id).map(|handle| (id, handle)))
            .collect()
    };
    for (terminal_id, mut handle) in removed {
        let exit = TerminalExit {
            terminal_id,
            exit_code: None,
            signal: None,
            reason: reason.map(str::to_string),
        };
        if let Some(text) = serialize_notification(methods::TERMINAL_EXIT, exit) {
            handle.fan_out(&text);
        }
    }
}

/// A page's connection ended: it is no longer attached to its terminals. The
/// PTYs stay — a page that comes back finds them (E-10) — until nobody has
/// come back for `BERRY_TERMINAL_DETACHED_TIMEOUT_MS`.
fn detach_client(state: &AppState, conn_id: u64) {
    let mut map = lock_terminals(state);
    for handle in map.values_mut() {
        handle.attachers.retain(|client| client.conn_id != conn_id);
        handle.note_detached();
    }
}

/// Sweep interval derived from the idle timeout: half the timeout, clamped to
/// `25ms..=60s` (a 50ms test timeout sweeps every 25ms; the 15 minute default
/// sweeps every 60s).
pub fn sweep_interval(idle_timeout_ms: u64) -> Duration {
    let half = idle_timeout_ms / 2;
    Duration::from_millis(half.clamp(25, 60_000).max(1))
}

/// Spawn the periodic terminal idle sweeper (M-05). Call from inside a tokio
/// runtime (`main` / the test hub harness via `state::spawn_background_tasks`).
pub fn spawn_terminal_idle_sweeper(
    state: AppState,
    interval: Duration,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            ticker.tick().await;
            sweep_idle_terminals(&state).await;
        }
    })
}

/// Close every terminal that is over: idle for at least
/// `BERRY_TERMINAL_IDLE_TIMEOUT_MS`, or with no page attached for at least
/// `BERRY_TERMINAL_DETACHED_TIMEOUT_MS` (E-10). Each is removed from the
/// registry, the runner is asked to close the PTY (best effort) and the pages
/// attached to it are told `terminal.exit{exitCode:null, signal:null}`.
/// Returns the number closed.
pub async fn sweep_idle_terminals(state: &AppState) -> usize {
    let idle_ms = state.config.terminal_idle_timeout_ms.min(i64::MAX as u64) as i64;
    let detached_ms = state
        .config
        .terminal_detached_timeout_ms
        .min(i64::MAX as u64) as i64;
    if idle_ms == 0 && detached_ms == 0 {
        return 0;
    }
    let now = now_ms();
    let mut expired: Vec<(String, TerminalHandle)> = {
        let mut map = lock_terminals(state);
        let ids: Vec<String> = map
            .iter()
            .filter(|(_, handle)| {
                (idle_ms > 0 && now.saturating_sub(handle.last_activity_ms) >= idle_ms)
                    || (detached_ms > 0
                        && handle
                            .detached_at_ms
                            .is_some_and(|since| now.saturating_sub(since) >= detached_ms))
            })
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| map.remove(&id).map(|handle| (id, handle)))
            .collect()
    };
    for (terminal_id, handle) in &mut expired {
        if let Some(frame) = serialize_notification(
            methods::HUB_COMMAND_TERMINAL_CLOSE,
            TerminalCloseParams {
                terminal_id: terminal_id.clone(),
            },
        ) {
            let _ = send_to_runner(state, &handle.machine_id, handle.runner_conn_id, frame).await;
        }
        let exit = TerminalExit {
            terminal_id: terminal_id.clone(),
            exit_code: None,
            signal: None,
            reason: None,
        };
        if let Some(text) = serialize_notification(methods::TERMINAL_EXIT, exit) {
            handle.fan_out(&text);
        }
        tracing::info!(
            terminal_id = %terminal_id,
            session_id = %handle.session_id,
            machine_id = %handle.machine_id,
            detached = handle.detached_at_ms.is_some(),
            "terminal closed after timeout (idle, or no page came back)"
        );
    }
    expired.len()
}
