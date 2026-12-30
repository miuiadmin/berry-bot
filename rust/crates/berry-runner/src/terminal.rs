//! Runner-side PTY management for the terminal channel (`hub.command.terminal_*`
//! -> `runner.terminal_*`).
//!
//! Each terminal is a real pseudo-terminal driven by `portable-pty`: a shell
//! process is spawned on the slave side, a blocking reader thread pumps master
//! output as base64 `runner.terminal_output` notifications (chunks of at most
//! [`READ_CHUNK_BYTES`] raw bytes), a dedicated blocking writer thread performs
//! `write_all`/`flush` on the master, and `hub.command.terminal_input` only
//! enqueues into that writer's bounded queue (`try_send`, never blocks the
//! async event loop). `_resize` updates the window size through the master
//! handle and `_close` kills the child; dropping the entry closes the input
//! queue so the writer thread exits and drops its PTY handle. When the PTY
//! reaches EOF the reader thread reaps the child and emits
//! `runner.terminal_exit{terminalId, exitCode?, signal?}` once.
//!
//! Security hardening (H-01):
//! - the client-supplied `terminal.open.shell` is **ignored**; the shell comes
//!   only from `BERRY_RUNNER_TERMINAL_SHELL` -> `$SHELL` -> `/bin/sh`
//!   (`cmd.exe` on Windows).
//! - `cwd` is canonicalized and must be an existing directory; when
//!   `BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` is set it must live under one of
//!   the configured roots (`cwd not allowed` error otherwise, nothing spawned).
//!
//! Backpressure (M-06/M-07): the shared outbound hub queue is bounded. The
//! reader thread blocks (`blocking_send`) when it is full so PTY output stops
//! growing in memory; error frames emitted from the async event loop use
//! `try_send` and are dropped (with a warning) when the queue is full; input
//! that cannot be enqueued to the writer queue is dropped with a
//! `runner.terminal_error`.
//!
//! Errors (unknown terminal id, invalid base64, spawn/write/resize failure)
//! are reported as `runner.terminal_error{terminalId, message}`.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Mutex};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use berry_protocol::protocol::methods;
use berry_protocol::{
    RpcNotification, RunnerTerminalError, RunnerTerminalExit, RunnerTerminalOpenParams,
    RunnerTerminalOutput, TerminalCloseParams, TerminalInputParams, TerminalResizeParams,
};
use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use tokio::sync::mpsc;

use crate::util::{CwdPolicy, TERMINAL_SHELL_ENV, lock_or_recover};

/// Raw bytes read from the PTY master per `runner.terminal_output` frame
/// (base64 expands 16 KiB to ~21.8 KiB).
pub const READ_CHUNK_BYTES: usize = 16 * 1024;
/// Maximum raw bytes decoded from one `hub.command.terminal_input`.
pub const MAX_INPUT_BYTES: usize = 64 * 1024;
/// Capacity of the per-terminal bounded input queue (chunks). Worst-case
/// buffered input per terminal = 64 chunks × 64 KiB = 4 MiB.
pub const INPUT_QUEUE_CAPACITY: usize = 64;

/// Server-side terminal policy (never derived from client parameters).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TerminalPolicy {
    /// `BERRY_RUNNER_TERMINAL_SHELL` override. `None` falls back to `$SHELL`
    /// and then `/bin/sh` (`cmd.exe` on Windows).
    pub shell: Option<String>,
    /// Working-directory policy (`BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS`).
    pub cwd: CwdPolicy,
}

impl TerminalPolicy {
    pub fn from_env() -> Self {
        let shell = std::env::var(TERMINAL_SHELL_ENV)
            .ok()
            .map(|raw| raw.trim().to_string())
            .filter(|raw| !raw.is_empty());
        Self {
            shell,
            cwd: CwdPolicy::from_env(),
        }
    }
}

struct PtyTerminal {
    /// Unique per terminal instance: lets the reader thread remove the map
    /// entry only when it still refers to this PTY (id may be reused after a
    /// close).
    generation: u64,
    /// `MasterPty` is `Send` but not `Sync`, so it stays inside the manager
    /// mutex and is never shared across threads (resize happens under the
    /// registry lock; the reader/writer threads each own a cloned fd).
    master: Box<dyn MasterPty + Send>,
    /// Bounded queue feeding the dedicated blocking writer thread.
    input: std_mpsc::SyncSender<Vec<u8>>,
    killer: Arc<Mutex<Box<dyn ChildKiller + Send + Sync>>>,
    exited: Arc<AtomicBool>,
}

/// Live PTY terminals owned by one runner hub connection.
pub struct TerminalManager {
    out: mpsc::Sender<String>,
    default_cwd: Option<PathBuf>,
    policy: TerminalPolicy,
    terminals: Mutex<HashMap<String, PtyTerminal>>,
    next_generation: AtomicU64,
}

impl TerminalManager {
    pub fn new(out: mpsc::Sender<String>, default_cwd: Option<PathBuf>) -> Self {
        Self::with_policy(out, default_cwd, TerminalPolicy::from_env())
    }

    pub fn with_policy(
        out: mpsc::Sender<String>,
        default_cwd: Option<PathBuf>,
        policy: TerminalPolicy,
    ) -> Self {
        Self {
            out,
            default_cwd,
            policy,
            terminals: Mutex::new(HashMap::new()),
            next_generation: AtomicU64::new(1),
        }
    }

    fn encode_frame<T: Serialize>(method: &str, params: &T) -> Option<String> {
        let value = match serde_json::to_value(params) {
            Ok(value) => value,
            Err(err) => {
                tracing::warn!(error = %err, method, "failed to serialize terminal frame");
                return None;
            }
        };
        let frame = RpcNotification {
            method: method.to_string(),
            params: Some(value),
        };
        match serde_json::to_string(&frame) {
            Ok(text) => Some(text),
            Err(err) => {
                tracing::warn!(error = %err, method, "failed to serialize terminal frame");
                None
            }
        }
    }

    /// Enqueue a terminal frame without blocking (used from the async hub
    /// event loop). When the bounded outbound queue is full the frame is
    /// dropped with a warning; terminal output itself never takes this path
    /// (the reader thread applies backpressure instead).
    fn emit_try<T: Serialize>(&self, method: &str, params: T) {
        let Some(text) = Self::encode_frame(method, &params) else {
            return;
        };
        match self.out.try_send(text) {
            Ok(()) => {}
            Err(mpsc::error::TrySendError::Full(_)) => {
                tracing::warn!(method, "outbound queue full; dropping terminal frame");
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                tracing::debug!(method, "outbound queue closed; dropping terminal frame");
            }
        }
    }

    /// Enqueue a terminal frame from a dedicated std thread, blocking while
    /// the bounded outbound queue is full (natural backpressure, bounded
    /// memory). Returns `false` once the queue is closed.
    fn emit_blocking<T: Serialize>(&self, method: &str, params: T) -> bool {
        let Some(text) = Self::encode_frame(method, &params) else {
            return true;
        };
        self.out.blocking_send(text).is_ok()
    }

    /// Emit `runner.terminal_error{terminalId, message}` (non-blocking).
    pub fn emit_error(&self, terminal_id: &str, message: impl Into<String>) {
        self.emit_try(
            methods::RUNNER_TERMINAL_ERROR,
            RunnerTerminalError {
                terminal_id: terminal_id.to_string(),
                message: message.into(),
            },
        );
    }

    fn emit_error_blocking(&self, terminal_id: &str, message: impl Into<String>) {
        self.emit_blocking(
            methods::RUNNER_TERMINAL_ERROR,
            RunnerTerminalError {
                terminal_id: terminal_id.to_string(),
                message: message.into(),
            },
        );
    }

    fn take(&self, terminal_id: &str) -> Option<PtyTerminal> {
        let mut map = lock_or_recover(&self.terminals);
        map.remove(terminal_id)
    }

    /// Remove the map entry only if it still is the terminal instance
    /// identified by `generation`.
    fn forget(&self, terminal_id: &str, generation: u64) {
        let mut map = lock_or_recover(&self.terminals);
        let same = map
            .get(terminal_id)
            .map(|terminal| terminal.generation == generation)
            .unwrap_or(false);
        if same {
            map.remove(terminal_id);
        }
    }

    /// `hub.command.terminal_open`: spawn a shell inside a fresh PTY.
    ///
    /// Shell: `BERRY_RUNNER_TERMINAL_SHELL` > `$SHELL` > `/bin/sh` (`cmd.exe`
    /// on Windows); `params.shell` is ignored. cwd: `params.cwd` > runner
    /// config cwd > runner process cwd, canonicalized and validated against
    /// `BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS`. A duplicate terminal id, a
    /// disallowed cwd or a spawn failure is reported as `runner.terminal_error`.
    pub fn open(self: &Arc<Self>, params: RunnerTerminalOpenParams) {
        let terminal_id = params.terminal_id.trim().to_string();
        if terminal_id.is_empty() {
            self.emit_error("", "terminal_open requires terminalId");
            return;
        }
        if params.cols == 0 || params.rows == 0 {
            self.emit_error(
                &terminal_id,
                "terminal_open requires cols >= 1 and rows >= 1",
            );
            return;
        }
        let exists = {
            let map = lock_or_recover(&self.terminals);
            map.contains_key(&terminal_id)
        };
        if exists {
            self.emit_error(
                &terminal_id,
                format!("terminal {terminal_id} already exists"),
            );
            return;
        }
        if let Err(message) = self.spawn_pty(&terminal_id, &params) {
            self.emit_error(&terminal_id, message);
        }
    }

    fn spawn_pty(
        self: &Arc<Self>,
        terminal_id: &str,
        params: &RunnerTerminalOpenParams,
    ) -> Result<(), String> {
        // H-01: never execute a client-supplied shell program.
        if let Some(requested) = params
            .shell
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            tracing::info!(
                terminal_id = %terminal_id,
                requested_shell = %requested,
                "ignoring client-supplied terminal shell"
            );
        }
        let shell = resolve_shell(self.policy.shell.as_deref());

        // Validate the effective cwd before allocating the PTY: canonicalize,
        // require an existing directory, and (when configured) require it to
        // live under an allowed root.
        let requested_cwd = params
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let effective_cwd = requested_cwd.or_else(|| self.default_cwd.clone());
        let cwd = match effective_cwd.as_deref() {
            Some(path) => Some(self.policy.cwd.check(path, true)?),
            None if self.policy.cwd.allowed_roots.is_some() => {
                let current = std::env::current_dir()
                    .map_err(|err| format!("cwd not allowed: current dir unavailable: {err}"))?;
                Some(self.policy.cwd.check(&current, true)?)
            }
            None => None,
        };

        let pty_system = native_pty_system();
        let size = PtySize {
            rows: params.rows,
            cols: params.cols,
            pixel_width: 0,
            pixel_height: 0,
        };
        let pair = pty_system
            .openpty(size)
            .map_err(|err| format!("openpty failed: {err}"))?;

        let mut cmd = CommandBuilder::new(&shell);
        cmd.env("TERM", "xterm-256color");
        // Berry 2.1 `2.1-W0-01` (`RC-P5`): strip sensitive Hub/Runner/Agent
        // credentials from interactive user PTY shells and mark the shell.
        for secret_env in [
            "BERRY_RUNNER_TOKEN",
            "BERRY_CLIENT_TOKEN",
            "BERRY_SESSION_TOKEN",
            "BERRY_HUB_TOKEN",
            "BERRY_HUB_MYSQL_URL",
            "BERRY_TOKEN",
            "BERRY_TOOL_SOCK",
            "BERRY_PI_MCP_TOKEN_FILE",
        ] {
            cmd.env_remove(secret_env);
        }
        cmd.env("BERRY_USER_TERMINAL", "1");
        if let Some(cwd) = cwd {
            cmd.cwd(cwd);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|err| format!("spawn shell `{shell}` failed: {err}"))?;
        // Close the slave side in the runner so the master reader observes EOF
        // when the child process (the last slave holder) exits.
        drop(pair.slave);

        let reader = match pair.master.try_clone_reader() {
            Ok(reader) => reader,
            Err(err) => {
                let _ = child.kill();
                return Err(format!("pty reader failed: {err}"));
            }
        };
        let writer = match pair.master.take_writer() {
            Ok(writer) => writer,
            Err(err) => {
                let _ = child.kill();
                return Err(format!("pty writer failed: {err}"));
            }
        };
        let killer = child.clone_killer();
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed);
        let exited = Arc::new(AtomicBool::new(false));
        let (input_tx, input_rx) = std_mpsc::sync_channel::<Vec<u8>>(INPUT_QUEUE_CAPACITY);
        let terminal = PtyTerminal {
            generation,
            master: pair.master,
            input: input_tx,
            killer: Arc::new(Mutex::new(killer)),
            exited: exited.clone(),
        };

        {
            let mut map = lock_or_recover(&self.terminals);
            if map.contains_key(terminal_id) {
                drop(map);
                let _ = child.kill();
                return Err(format!("terminal {terminal_id} already exists"));
            }
            map.insert(terminal_id.to_string(), terminal);
        }

        let manager = self.clone();
        let tid = terminal_id.to_string();
        let reader_exited = exited.clone();
        let spawned = std::thread::Builder::new()
            .name(format!("pty-{tid}"))
            .spawn(move || read_loop(manager, tid, generation, reader, child, reader_exited));
        if let Err(err) = spawned {
            self.forget(terminal_id, generation);
            if let Some(terminal) = self.take(terminal_id) {
                terminal.exited.store(true, Ordering::SeqCst);
                let mut killer = lock_or_recover(&terminal.killer);
                let _ = killer.kill();
            }
            return Err(format!("spawn pty reader thread failed: {err}"));
        }

        let manager = self.clone();
        let tid = terminal_id.to_string();
        let writer_thread = std::thread::Builder::new()
            .name(format!("ptyw-{tid}"))
            .spawn(move || write_loop(manager, tid, input_rx, writer));
        if let Err(err) = writer_thread {
            if let Some(terminal) = self.take(terminal_id) {
                // Mark exited so the reader thread does not emit a bogus
                // terminal_exit for a terminal that never opened.
                terminal.exited.store(true, Ordering::SeqCst);
                let mut killer = lock_or_recover(&terminal.killer);
                let _ = killer.kill();
            }
            return Err(format!("spawn pty writer thread failed: {err}"));
        }
        Ok(())
    }

    /// `hub.command.terminal_input`: decode base64 and hand the bytes to the
    /// terminal's dedicated writer thread. Never blocks the async event loop:
    /// a full queue drops the chunk (with a warning + `terminal_error`).
    pub fn input(&self, params: TerminalInputParams) {
        let TerminalInputParams { terminal_id, data } = params;
        let bytes = match STANDARD.decode(data.as_bytes()) {
            Ok(bytes) => bytes,
            Err(err) => {
                self.emit_error(&terminal_id, format!("invalid base64 input: {err}"));
                return;
            }
        };
        if bytes.len() > MAX_INPUT_BYTES {
            self.emit_error(&terminal_id, "terminal input exceeds 64 KiB");
            return;
        }
        let sender = {
            let map = lock_or_recover(&self.terminals);
            map.get(&terminal_id).map(|terminal| terminal.input.clone())
        };
        let Some(sender) = sender else {
            self.emit_error(&terminal_id, format!("unknown terminal {terminal_id}"));
            return;
        };
        match sender.try_send(bytes) {
            Ok(()) => {}
            Err(std_mpsc::TrySendError::Full(_)) => {
                tracing::warn!(
                    terminal_id = %terminal_id,
                    "terminal input dropped: writer queue full"
                );
                self.emit_error(&terminal_id, "terminal input queue full");
            }
            Err(std_mpsc::TrySendError::Disconnected(_)) => {
                tracing::warn!(
                    terminal_id = %terminal_id,
                    "terminal input dropped: pty writer unavailable"
                );
                self.emit_error(&terminal_id, "terminal input unavailable");
            }
        }
    }

    /// `hub.command.terminal_resize`: update the PTY window size.
    pub fn resize(&self, params: TerminalResizeParams) {
        let TerminalResizeParams {
            terminal_id,
            cols,
            rows,
        } = params;
        if cols == 0 || rows == 0 {
            self.emit_error(
                &terminal_id,
                "terminal resize requires cols >= 1 and rows >= 1",
            );
            return;
        }
        let resize_result = {
            let map = lock_or_recover(&self.terminals);
            map.get(&terminal_id).map(|terminal| {
                terminal.master.resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
            })
        };
        match resize_result {
            Some(Ok(())) => {}
            Some(Err(err)) => {
                self.emit_error(&terminal_id, format!("terminal resize failed: {err}"));
            }
            None => self.emit_error(&terminal_id, format!("unknown terminal {terminal_id}")),
        }
    }

    /// `hub.command.terminal_close`: kill the child and drop the entry (which
    /// drops the input queue sender so the writer thread exits). The reader
    /// thread reaps the exit status and emits `runner.terminal_exit`.
    pub fn close(&self, params: TerminalCloseParams) {
        let terminal_id = params.terminal_id;
        let Some(terminal) = self.take(&terminal_id) else {
            self.emit_error(&terminal_id, format!("unknown terminal {terminal_id}"));
            return;
        };
        {
            let mut killer = lock_or_recover(&terminal.killer);
            if let Err(err) = killer.kill() {
                tracing::warn!(error = %err, terminal_id = %terminal_id, "failed to kill pty child");
            }
        }
        // `terminal` (and its input sender) drops here, so the writer thread
        // sees a disconnected queue and exits after any in-flight write.
    }

    /// Kill every live terminal (used when the hub connection ends).
    pub fn close_all(&self) {
        let drained: Vec<PtyTerminal> = {
            let mut map = lock_or_recover(&self.terminals);
            map.drain().map(|(_, terminal)| terminal).collect()
        };
        for terminal in drained {
            terminal.exited.store(true, Ordering::SeqCst);
            let mut killer = lock_or_recover(&terminal.killer);
            let _ = killer.kill();
        }
    }
}

/// Resolve the shell program from server-side configuration only.
fn resolve_shell_from(configured: Option<&str>, process_shell: Option<&str>) -> String {
    if let Some(shell) = configured.map(str::trim).filter(|s| !s.is_empty()) {
        return shell.to_string();
    }
    if let Some(shell) = process_shell.map(str::trim).filter(|s| !s.is_empty()) {
        return shell.to_string();
    }
    if cfg!(windows) {
        "cmd.exe".to_string()
    } else {
        "/bin/sh".to_string()
    }
}

fn resolve_shell(configured: Option<&str>) -> String {
    let process_shell = std::env::var("SHELL").ok();
    resolve_shell_from(configured, process_shell.as_deref())
}

/// Blocking reader thread: pump master output as `runner.terminal_output`
/// (blocking on the bounded outbound queue once it is full), then reap the
/// child and emit `runner.terminal_exit` once.
fn read_loop(
    manager: Arc<TerminalManager>,
    terminal_id: String,
    generation: u64,
    mut reader: Box<dyn Read + Send>,
    mut child: Box<dyn Child + Send + Sync>,
    exited: Arc<AtomicBool>,
) {
    let mut buf = [0u8; READ_CHUNK_BYTES];
    let mut outbound_open = true;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let data = STANDARD.encode(&buf[..n]);
                let delivered = manager.emit_blocking(
                    methods::RUNNER_TERMINAL_OUTPUT,
                    RunnerTerminalOutput {
                        terminal_id: terminal_id.clone(),
                        data,
                    },
                );
                if !delivered {
                    // The hub connection (outbound receiver) is gone: stop
                    // pumping and kill the child below.
                    outbound_open = false;
                    break;
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    if !outbound_open {
        let _ = child.kill();
    }
    let status = child.wait().ok();
    if !exited.swap(true, Ordering::SeqCst) {
        let (exit_code, signal) = match status {
            Some(status) => match status.signal() {
                Some(signal) => (None, Some(signal.to_string())),
                None => (Some(status.exit_code() as i32), None),
            },
            None => (None, None),
        };
        manager.emit_blocking(
            methods::RUNNER_TERMINAL_EXIT,
            RunnerTerminalExit {
                terminal_id: terminal_id.clone(),
                exit_code,
                signal,
            },
        );
    }
    manager.forget(&terminal_id, generation);
}

/// Dedicated blocking writer thread: performs `write_all` + `flush` for each
/// queued input chunk. Blocks (without growing memory) when the child stops
/// reading stdin; exits when the input queue is dropped/closed (terminal
/// closed or entry forgotten), releasing the PTY write handle.
fn write_loop(
    manager: Arc<TerminalManager>,
    terminal_id: String,
    rx: std_mpsc::Receiver<Vec<u8>>,
    mut writer: Box<dyn Write + Send>,
) {
    while let Ok(bytes) = rx.recv() {
        if let Err(err) = writer.write_all(&bytes).and_then(|_| writer.flush()) {
            manager.emit_error_blocking(&terminal_id, format!("terminal write failed: {err}"));
            break;
        }
    }
    // Dropping `writer` releases the PTY write handle; dropping `rx` is the
    // writer thread's exit condition.
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn default_shell() -> &'static str {
        if cfg!(windows) { "cmd.exe" } else { "/bin/sh" }
    }

    #[test]
    fn resolve_shell_prefers_configured_then_process_shell() {
        assert_eq!(
            resolve_shell_from(Some("/bin/zsh"), Some("/bin/bash")),
            "/bin/zsh"
        );
        assert_eq!(resolve_shell_from(Some("  /bin/zsh  "), None), "/bin/zsh");
        assert_eq!(
            resolve_shell_from(Some("   "), Some("/bin/bash")),
            "/bin/bash"
        );
        assert_eq!(
            resolve_shell_from(Some("  "), Some("  /bin/sh  ")),
            "/bin/sh"
        );
        assert_eq!(resolve_shell_from(None, Some("   ")), default_shell());
        assert_eq!(resolve_shell_from(None, None), default_shell());
    }

    #[tokio::test]
    async fn emit_try_drops_when_outbound_queue_is_full() {
        let (tx, mut rx) = mpsc::channel::<String>(1);
        let manager = TerminalManager::with_policy(tx, None, TerminalPolicy::default());
        manager.emit_error("t-first", "first");
        // Queue is full: this must return without blocking or panicking, and
        // the second frame is dropped.
        manager.emit_error("t-second", "second");
        let first = rx.try_recv().expect("first frame queued");
        assert!(first.contains("t-first"), "unexpected frame: {first}");
        assert!(
            rx.try_recv().is_err(),
            "second frame must be dropped when the outbound queue is full"
        );
    }

    #[tokio::test]
    async fn emit_blocking_applies_backpressure_from_std_thread() {
        let (tx, mut rx) = mpsc::channel::<String>(1);
        let manager = Arc::new(TerminalManager::with_policy(
            tx,
            None,
            TerminalPolicy::default(),
        ));
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let worker = manager.clone();
        let handle = std::thread::spawn(move || {
            assert!(worker.emit_blocking(
                methods::RUNNER_TERMINAL_ERROR,
                RunnerTerminalError {
                    terminal_id: "t1".into(),
                    message: "one".into(),
                }
            ));
            assert!(worker.emit_blocking(
                methods::RUNNER_TERMINAL_ERROR,
                RunnerTerminalError {
                    terminal_id: "t1".into(),
                    message: "two".into(),
                }
            ));
            let _ = done_tx.send(());
        });
        // The first frame fills capacity=1; the second blocking_send must
        // wait until the receiver drains it.
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            done_rx.try_recv().is_err(),
            "second blocking emit must not finish while the queue is full"
        );
        let first = rx.recv().await.expect("first frame");
        assert!(first.contains("\"one\""), "unexpected frame: {first}");
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("blocking emit unblocked after capacity freed");
        let second = rx.recv().await.expect("second frame");
        assert!(second.contains("\"two\""), "unexpected frame: {second}");
        handle.join().expect("writer thread finished");
    }
}
