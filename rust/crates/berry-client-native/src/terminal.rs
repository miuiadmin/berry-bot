//! Terminal / PTY channel client (`/ws/v1/terminal`) — native targets only.
//!
//! Mirrors the web `core-bridge/terminal.ts` semantics against the hub's
//! protocol v1 terminal channel:
//!
//! - client → hub: `terminal.open{sessionId, cols, rows, reattach:true}`,
//!   `terminal.input{terminalId, data(base64)}`, `terminal.resize{...}`,
//!   `terminal.close{terminalId}` (all notifications; no request id).
//! - hub → client: `terminal.opened`, `terminal.output` (base64 raw bytes),
//!   `terminal.exit`, `terminal.error`.
//!
//! The connection mints a 30 s single-use stream ticket on every connect and
//! reconnect (minting a fresh stream ticket, or sending the token as a Bearer header), keeps the terminal
//! alive across drops (the hub keeps the PTY detached for a page that comes
//! back; every `terminal.open` asks to `reattach`), and streams output bytes
//! through a small UTF-8 decoder so multi-byte characters split across frames
//! survive. Events are pushed to a listener callback and mirrored on a
//! broadcast channel.

use std::sync::{Arc, Mutex};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use berry_protocol::{
    TerminalCloseParams, TerminalError, TerminalExit, TerminalInputParams, TerminalOpenParams,
    TerminalOpened, TerminalOutput, TerminalResizeParams, methods,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use berry_client_kernel::error::ClientError;
use berry_client_kernel::frame::{HubFrame, reconnect_delay, ws_url_with_ticket};
use berry_client_kernel::rest::RestClient;
use berry_client_kernel::runtime::{self, MaybeSendSync, TaskHandle};
use berry_client_kernel::{WsSender, connect_split_with_token};

/// Clear scrollback (`3J`), the screen (`2J`) and home the cursor (`H`); sent
/// as an output event right after a reattached `ready` so the hub's replay
/// replaces the stale screen instead of appending below it.
pub const TERMINAL_RESET_SCREEN: &str = "\u{1b}[3J\u{1b}[2J\u{1b}[H";

/// Configuration for one [`TerminalClient`] (one session terminal channel).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalConfig {
    /// REST base URL, e.g. `https://berry.ucyy.cn` (mints stream tickets).
    pub http_url: String,
    /// Terminal WebSocket URL, e.g. `wss://berry.ucyy.cn/ws/v1/terminal`.
    pub ws_url: String,
    /// Client bearer token (empty = no token).
    #[serde(default)]
    pub client_token: Option<String>,
    /// Session whose terminals this channel opens.
    pub session_id: String,
}

/// Event pushed by [`TerminalClient`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum TerminalEvent {
    /// `terminal.open` was sent for this size; waiting for `terminal.opened`.
    Opening { cols: u16, rows: u16 },
    /// `terminal.opened`: the PTY exists (`reattached` = came back to a live
    /// terminal after a drop; the replay follows).
    Ready {
        terminal_id: String,
        session_id: String,
        cols: u16,
        rows: u16,
        shell: Option<String>,
        reattached: bool,
    },
    /// `terminal.output`: decoded UTF-8 text (multi-byte safe across frames).
    Output { terminal_id: String, data: String },
    /// `terminal.exit`: the PTY ended (code/signal may be unknown).
    Exit {
        terminal_id: String,
        exit_code: Option<i32>,
        signal: Option<String>,
    },
    /// `terminal.error` or a transport failure before a terminal existed.
    Error {
        terminal_id: Option<String>,
        code: Option<String>,
        message: String,
    },
    /// The socket dropped while a terminal was open (a reconnect follows).
    Disconnected { reason: String },
}

impl TerminalEvent {
    /// `(kind, payload_json)` pair handed to FFI listeners.
    pub fn parts(&self) -> (String, String) {
        let kind = match self {
            Self::Opening { .. } => "opening",
            Self::Ready { .. } => "ready",
            Self::Output { .. } => "output",
            Self::Exit { .. } => "exit",
            Self::Error { .. } => "error",
            Self::Disconnected { .. } => "disconnected",
        };
        (
            kind.to_string(),
            serde_json::to_string(self).unwrap_or_else(|_| "null".to_string()),
        )
    }
}

trait TerminalListenerFn: Fn(TerminalEvent) + MaybeSendSync {}
impl<T: Fn(TerminalEvent) + MaybeSendSync> TerminalListenerFn for T {}

type TerminalListener = Arc<dyn TerminalListenerFn>;

#[derive(Default)]
struct TerminalState {
    terminal_id: Option<String>,
    opening_pending: bool,
    connected: bool,
}

struct TerminalInner {
    config: TerminalConfig,
    rest: RestClient,
    listener: Mutex<Option<TerminalListener>>,
    broadcast: tokio::sync::broadcast::Sender<TerminalEvent>,
    sender: tokio::sync::Mutex<Option<WsSender>>,
    task: Mutex<Option<TaskHandle>>,
    stop: tokio::sync::watch::Sender<bool>,
    state: Mutex<TerminalState>,
    size: Mutex<(u16, u16)>,
    /// Pending incomplete UTF-8 bytes from the previous `terminal.output`.
    utf8_pending: Mutex<Vec<u8>>,
}

/// Handle to one session's terminal channel (cheap to clone).
#[derive(Clone)]
pub struct TerminalClient {
    inner: Arc<TerminalInner>,
}

impl TerminalClient {
    /// Create a terminal client (no connection yet).
    pub fn new(config: TerminalConfig) -> Self {
        let rest = RestClient::new(config.http_url.clone(), config.client_token.clone());
        let (broadcast, _) = tokio::sync::broadcast::channel(64);
        let (stop, _) = tokio::sync::watch::channel(false);
        Self {
            inner: Arc::new(TerminalInner {
                config,
                rest,
                listener: Mutex::new(None),
                broadcast,
                sender: tokio::sync::Mutex::new(None),
                task: Mutex::new(None),
                stop,
                state: Mutex::new(TerminalState::default()),
                size: Mutex::new((80, 24)),
                utf8_pending: Mutex::new(Vec::new()),
            }),
        }
    }

    /// Register (or replace) the event listener.
    pub fn set_listener(&self, listener: impl Fn(TerminalEvent) + MaybeSendSync + 'static) {
        *self
            .inner
            .listener
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::new(listener));
    }

    /// Remove the event listener.
    pub fn clear_listener(&self) {
        *self
            .inner
            .listener
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = None;
    }

    /// Subscribe to the event stream (alternative to a listener).
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<TerminalEvent> {
        self.inner.broadcast.subscribe()
    }

    /// The live terminal id (`None` until `terminal.opened`).
    pub fn terminal_id(&self) -> Option<String> {
        self.inner.state().terminal_id.clone()
    }

    /// Whether the terminal socket is open.
    pub fn is_connected(&self) -> bool {
        self.inner.state().connected
    }

    /// Open (or re-open) a terminal of `cols × rows`, asking the hub to
    /// reattach a detached terminal on this session when one exists. Returns
    /// immediately; progress arrives as [`TerminalEvent`]s. A failed first
    /// connect is reported as an `Error` event and retried with backoff.
    pub async fn connect(&self, cols: u16, rows: u16) -> Result<(), ClientError> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        *self
            .inner
            .size
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = (cols, rows);
        self.stop_task();
        self.inner.set_stop(false);
        let mut stop = self.inner.stop.subscribe();
        let inner = self.inner.clone();
        let handle = runtime::spawn(async move {
            supervise(inner, &mut stop).await;
        });
        *self
            .inner
            .task
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = Some(handle);
        Ok(())
    }

    /// Write raw text input to the PTY (UTF-8 → base64 `terminal.input`).
    /// Errors with [`ClientError::NotConnected`] when no terminal is ready.
    pub async fn write(&self, data: &str) -> Result<(), ClientError> {
        let terminal_id = self
            .inner
            .state()
            .terminal_id
            .clone()
            .ok_or(ClientError::NotConnected)?;
        let params = TerminalInputParams {
            terminal_id,
            data: STANDARD.encode(data.as_bytes()),
        };
        self.inner
            .send_notification(methods::TERMINAL_INPUT, to_value(&params)?)
            .await
    }

    /// Resize the PTY; remembered for the next open if none is live yet.
    pub async fn resize(&self, cols: u16, rows: u16) -> Result<(), ClientError> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        *self
            .inner
            .size
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = (cols, rows);
        let terminal_id = match self.inner.state().terminal_id.clone() {
            Some(id) => id,
            None => return Ok(()),
        };
        let params = TerminalResizeParams {
            terminal_id,
            cols,
            rows,
        };
        self.inner
            .send_notification(methods::TERMINAL_RESIZE, to_value(&params)?)
            .await
    }

    /// Close the terminal: tell the hub to kill the PTY (best effort) and stop
    /// the supervisor. No events are emitted.
    pub async fn close(&self) {
        let terminal_id = self.inner.take_terminal_id();
        if let Some(terminal_id) = terminal_id {
            let params = TerminalCloseParams { terminal_id };
            let _ = self
                .inner
                .send_notification(methods::TERMINAL_CLOSE, to_value_lossy(&params))
                .await;
        }
        self.stop_task();
    }

    fn stop_task(&self) {
        self.inner.set_stop(true);
        let handle = self
            .inner
            .task
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .take();
        if let Some(handle) = handle {
            handle.abort();
        }
        self.inner.clear_sender();
        self.inner.state().connected = false;
        self.inner.state().opening_pending = false;
        self.inner
            .utf8_pending
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
    }
}

impl TerminalInner {
    fn state(&self) -> std::sync::MutexGuard<'_, TerminalState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn size(&self) -> (u16, u16) {
        *self
            .size
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn set_stop(&self, stopped: bool) {
        let _ = self.stop.send(stopped);
    }

    fn stopped(&self) -> bool {
        *self.stop.borrow()
    }

    fn clear_sender(&self) {
        if let Ok(mut guard) = self.sender.try_lock() {
            *guard = None;
        }
    }

    fn take_terminal_id(&self) -> Option<String> {
        let mut state = self.state();
        state.opening_pending = false;
        state.terminal_id.take()
    }

    fn emit(&self, event: TerminalEvent) {
        let _ = self.broadcast.send(event.clone());
        let listener = self
            .listener
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone();
        if let Some(listener) = listener {
            listener(event);
        }
    }

    async fn send_notification(&self, method: &str, params: Value) -> Result<(), ClientError> {
        let mut guard = self.sender.lock().await;
        let sender = guard.as_mut().ok_or(ClientError::NotConnected)?;
        sender.send_notification(method, params).await
    }

    /// Build the terminal WS URL: fresh stream ticket when the hub supports
    /// it; `sessionId` is informational for the hub.
    async fn open_url(&self) -> String {
        let session_id = self.config.session_id.as_str();
        let separator = if self.config.ws_url.contains('?') {
            '&'
        } else {
            '?'
        };
        let base = format!(
            "{}{separator}sessionId={}",
            self.config.ws_url,
            encode_query_value(session_id)
        );
        let has_token = self
            .config
            .client_token
            .as_deref()
            .is_some_and(|t| !t.is_empty());
        if has_token {
            match self
                .rest
                .mint_stream_ticket("/ws/v1/terminal", Some(session_id))
                .await
            {
                Ok(ticket) => return ws_url_with_ticket(&base, &ticket),
                Err(_) => return base,
            }
        }
        base
    }

    fn handle_frame(&self, frame: HubFrame) {
        let HubFrame::Other(value) = frame else {
            return;
        };
        let Some(method) = value.get("method").and_then(Value::as_str) else {
            return;
        };
        let params = value.get("params").cloned().unwrap_or(Value::Null);
        match method {
            methods::TERMINAL_OPENED => {
                let Ok(opened) = serde_json::from_value::<TerminalOpened>(params) else {
                    return;
                };
                {
                    let mut state = self.state();
                    state.terminal_id = Some(opened.terminal_id.clone());
                    state.opening_pending = false;
                }
                let reattached = opened.reattached;
                let terminal_id = opened.terminal_id.clone();
                self.emit(TerminalEvent::Ready {
                    terminal_id: opened.terminal_id,
                    session_id: opened.session_id,
                    cols: opened.cols,
                    rows: opened.rows,
                    shell: opened.shell,
                    reattached,
                });
                if reattached {
                    self.emit(TerminalEvent::Output {
                        terminal_id,
                        data: TERMINAL_RESET_SCREEN.to_string(),
                    });
                }
            }
            methods::TERMINAL_OUTPUT => {
                let Ok(output) = serde_json::from_value::<TerminalOutput>(params) else {
                    return;
                };
                let current = self.state().terminal_id.clone();
                if current.as_deref() != Some(output.terminal_id.as_str()) {
                    return;
                }
                let Ok(bytes) = STANDARD.decode(output.data.as_bytes()) else {
                    return;
                };
                let text = self.decode_utf8(&bytes);
                if !text.is_empty() {
                    self.emit(TerminalEvent::Output {
                        terminal_id: output.terminal_id,
                        data: text,
                    });
                }
            }
            methods::TERMINAL_EXIT => {
                let Ok(exit) = serde_json::from_value::<TerminalExit>(params) else {
                    return;
                };
                {
                    let mut state = self.state();
                    if let Some(current) = state.terminal_id.as_deref()
                        && current != exit.terminal_id
                    {
                        return;
                    }
                    state.terminal_id = None;
                    state.opening_pending = false;
                }
                self.emit(TerminalEvent::Exit {
                    terminal_id: exit.terminal_id,
                    exit_code: exit.exit_code,
                    signal: exit.signal,
                });
            }
            methods::TERMINAL_ERROR => {
                let Ok(error) = serde_json::from_value::<TerminalError>(params) else {
                    return;
                };
                {
                    let mut state = self.state();
                    if let Some(terminal_id) = error.terminal_id.as_deref() {
                        if let Some(current) = state.terminal_id.as_deref() {
                            if current != terminal_id {
                                return;
                            }
                        } else if !state.opening_pending {
                            return;
                        }
                    }
                    state.opening_pending = false;
                    if error.terminal_id.is_some()
                        && state.terminal_id == error.terminal_id
                        && is_terminal_gone_error(&error.code)
                    {
                        state.terminal_id = None;
                    }
                }
                self.emit(TerminalEvent::Error {
                    terminal_id: error.terminal_id,
                    code: Some(error.code),
                    message: error.message,
                });
            }
            _ => {}
        }
    }

    fn decode_utf8(&self, bytes: &[u8]) -> String {
        let mut pending = self
            .utf8_pending
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&pending) {
                Ok(text) => {
                    out.push_str(text);
                    pending.clear();
                    break;
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    if valid > 0 {
                        out.push_str(std::str::from_utf8(&pending[..valid]).unwrap_or_default());
                    }
                    match err.error_len() {
                        Some(len) => {
                            out.push('\u{FFFD}');
                            pending.drain(..valid + len);
                        }
                        None => {
                            pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

async fn supervise(inner: Arc<TerminalInner>, stop: &mut tokio::sync::watch::Receiver<bool>) {
    let mut attempt: u32 = 0;
    loop {
        if *stop.borrow() || inner.stopped() {
            break;
        }
        let (cols, rows) = inner.size();
        let url = inner.open_url().await;
        let connected =
            match connect_split_with_token(&url, inner.config.client_token.as_deref()).await {
                Ok(parts) => parts,
                Err(err) => {
                    let message = err.to_string();
                    inner.emit(TerminalEvent::Error {
                        terminal_id: None,
                        code: Some("connect_error".to_string()),
                        message: format!("Disconnected: {message}"),
                    });
                    let delay = reconnect_delay(attempt);
                    attempt = attempt.saturating_add(1);
                    tokio::select! {
                        _ = stop.changed() => break,
                        _ = runtime::sleep(delay) => {}
                    }
                    continue;
                }
            };
        let (mut sender, mut receiver) = connected;
        let open = TerminalOpenParams {
            terminal_id: None,
            session_id: inner.config.session_id.clone(),
            cols,
            rows,
            cwd: None,
            shell: None,
            reattach: true,
        };
        let open_params = match to_value(&open) {
            Ok(value) => value,
            Err(_) => break,
        };
        {
            let mut state = inner.state();
            state.terminal_id = None;
            state.opening_pending = true;
            state.connected = true;
        }
        inner.emit(TerminalEvent::Opening { cols, rows });
        if let Err(err) = sender
            .send_notification(methods::TERMINAL_OPEN, open_params)
            .await
        {
            inner.state().connected = false;
            inner.emit(TerminalEvent::Error {
                terminal_id: None,
                code: Some("connect_error".to_string()),
                message: format!("Disconnected: {err}"),
            });
            let delay = reconnect_delay(attempt);
            attempt = attempt.saturating_add(1);
            tokio::select! {
                _ = stop.changed() => break,
                _ = runtime::sleep(delay) => {}
            }
            continue;
        }
        *inner.sender.lock().await = Some(sender);
        attempt = 0;

        loop {
            tokio::select! {
                biased;
                _ = stop.changed() => {
                    if *stop.borrow() || inner.stopped() {
                        break;
                    }
                }
                frame = receiver.recv_frame() => match frame {
                    Ok(Some(frame)) => inner.handle_frame(frame),
                    Ok(None) => break,
                    Err(_) => break,
                }
            }
        }

        inner.clear_sender();
        let had_terminal = {
            let mut state = inner.state();
            state.connected = false;
            let had = state.terminal_id.take().is_some();
            state.opening_pending = false;
            had
        };
        inner
            .utf8_pending
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clear();
        if inner.stopped() || *stop.borrow() {
            break;
        }
        let reason = "terminal connection closed".to_string();
        if had_terminal {
            inner.emit(TerminalEvent::Disconnected { reason });
        } else {
            inner.emit(TerminalEvent::Error {
                terminal_id: None,
                code: Some("connect_error".to_string()),
                message: format!("Disconnected: {reason}"),
            });
        }
        let delay = reconnect_delay(attempt);
        attempt = attempt.saturating_add(1);
        tokio::select! {
            _ = stop.changed() => break,
            _ = runtime::sleep(delay) => {}
        }
    }
    let mut state = inner.state();
    state.connected = false;
    state.opening_pending = false;
}

fn is_terminal_gone_error(code: &str) -> bool {
    matches!(
        code,
        "terminal_not_found"
            | "terminal_failed"
            | "session_not_found"
            | "runner_unavailable"
            | "terminal_exists"
            | "too_many_terminals"
    )
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, ClientError> {
    serde_json::to_value(value)
        .map_err(|err| ClientError::Protocol(format!("failed to encode frame: {err}")))
}

fn to_value_lossy<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

/// Percent-encode a query value (RFC 3986 unreserved characters kept).
fn encode_query_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn client() -> TerminalClient {
        TerminalClient::new(TerminalConfig {
            http_url: "http://127.0.0.1:1".to_string(),
            ws_url: "ws://127.0.0.1:1/ws/v1/terminal".to_string(),
            client_token: Some("test-token".to_string()),
            session_id: "sess_1".to_string(),
        })
    }

    #[test]
    fn utf8_stream_decoder_handles_split_multibyte_chars() {
        let client = client();
        // "你好" in UTF-8: 6 bytes; split in the middle of the second char.
        let bytes = "你好".as_bytes();
        let first = client.inner.decode_utf8(&bytes[..4]);
        assert_eq!(first, "你");
        let second = client.inner.decode_utf8(&bytes[4..]);
        assert_eq!(second, "好");
        // Invalid bytes become U+FFFD and do not poison later text.
        let mixed = client.inner.decode_utf8(&[0xff, b'a']);
        assert_eq!(mixed, "\u{FFFD}a");
    }

    #[test]
    fn opened_frame_emits_ready_and_reset_on_reattach() {
        let client = client();
        let events: Arc<Mutex<Vec<TerminalEvent>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        client.set_listener(move |event| sink.lock().unwrap().push(event));
        client.inner.handle_frame(HubFrame::Other(json!({
            "method": "terminal.opened",
            "params": {"terminalId": "term_1", "sessionId": "sess_1", "cols": 100, "rows": 30, "shell": "/bin/zsh", "reattached": true}
        })));
        assert_eq!(client.terminal_id().as_deref(), Some("term_1"));
        {
            let recorded = events.lock().unwrap();
            assert_eq!(recorded.len(), 2);
            assert!(
                matches!(&recorded[0], TerminalEvent::Ready { terminal_id, reattached: true, .. } if terminal_id == "term_1")
            );
            assert!(
                matches!(&recorded[1], TerminalEvent::Output { data, .. } if data == TERMINAL_RESET_SCREEN)
            );
        }

        // Output for a different terminal is ignored; the live one decodes.
        client.inner.handle_frame(HubFrame::Other(json!({
            "method": "terminal.output",
            "params": {"terminalId": "term_other", "data": STANDARD.encode(b"nope")}
        })));
        client.inner.handle_frame(HubFrame::Other(json!({
            "method": "terminal.output",
            "params": {"terminalId": "term_1", "data": STANDARD.encode("hi 你".as_bytes())}
        })));
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 3);
        assert!(matches!(&events[2], TerminalEvent::Output { data, .. } if data == "hi 你"));
    }

    #[test]
    fn exit_and_error_frames_update_state() {
        let client = client();
        client.inner.state().terminal_id = Some("term_1".to_string());
        client.inner.handle_frame(HubFrame::Other(json!({
            "method": "terminal.exit",
            "params": {"terminalId": "term_1", "exitCode": 0, "signal": null}
        })));
        assert!(client.terminal_id().is_none());

        client.inner.state().terminal_id = Some("term_2".to_string());
        client.inner.handle_frame(HubFrame::Other(json!({
            "method": "terminal.error",
            "params": {"terminalId": "term_2", "code": "terminal_failed", "message": "spawn failed"}
        })));
        assert!(
            client.terminal_id().is_none(),
            "gone errors clear the terminal"
        );
    }

    #[tokio::test]
    async fn write_requires_a_ready_terminal() {
        let client = client();
        let err = client.write("ls\n").await.unwrap_err();
        assert!(matches!(err, ClientError::NotConnected));
    }

    #[test]
    fn event_parts_are_kind_and_json() {
        let (kind, payload) = TerminalEvent::Output {
            terminal_id: "t".to_string(),
            data: "hi".to_string(),
        }
        .parts();
        assert_eq!(kind, "output");
        let parsed: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(parsed["type"], "output");
        assert_eq!(parsed["terminalId"], "t");
        assert_eq!(parsed["data"], "hi");
    }
}
