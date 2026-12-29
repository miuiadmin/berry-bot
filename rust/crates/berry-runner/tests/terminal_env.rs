//! Env-driven terminal / prompt cwd hardening tests (H-01):
//! - `BERRY_RUNNER_TERMINAL_SHELL` selects the shell program; a client-supplied
//!   `terminal.open.shell` is ignored.
//! - `BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS` bounds terminal cwd and agent
//!   prompt cwd (canonicalized, existing directory, under a configured root).
//! - A configured shell that cannot be spawned reports `runner.terminal_error`
//!   instead of panicking the runner.
//!
//! Kept as a single test in its own integration-test binary, running phases
//! sequentially, so process-wide env mutation cannot race other tests.

mod support;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use berry_protocol::protocol::methods;
use berry_protocol::{
    AnyFrame, BerryEvent, BerryEventPayload, PromptCommandParams, RpcNotification, RpcResponse,
    RunnerCommandReceipt, RunnerEventBatch, RunnerHello,
};
use berry_runner::RunnerConfig;
use berry_runner::config::PermissionMode;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;

type ServerWs = WebSocketStream<TcpStream>;

struct FakeHub {
    sink: SplitSink<ServerWs, Message>,
    stream: SplitStream<ServerWs>,
}

impl FakeHub {
    async fn accept(listener: &TcpListener) -> Self {
        let (tcp, _) = listener.accept().await.expect("accept runner");
        let ws = tokio_tungstenite::accept_async(tcp)
            .await
            .expect("ws handshake");
        let (mut sink, mut stream) = ws.split();
        let hello_wait = async {
            loop {
                let msg = stream.next().await.expect("frame").expect("frame ok");
                let Message::Text(text) = msg else { continue };
                let frame: AnyFrame = match serde_json::from_str(text.as_str()) {
                    Ok(frame) => frame,
                    Err(_) => continue,
                };
                if frame.method.as_deref() == Some(methods::RUNNER_HELLO) {
                    let id = frame.id.clone().expect("hello id");
                    let _hello: RunnerHello =
                        serde_json::from_value(frame.params.unwrap_or(Value::Null))
                            .expect("RunnerHello params");
                    let resp = RpcResponse {
                        id,
                        result: Some(json!({
                            "hubVersion": "test",
                            "protocolVersion": 1,
                            "apiVersion": 1
                        })),
                        error: None,
                    };
                    sink.send(Message::Text(serde_json::to_string(&resp).unwrap().into()))
                        .await
                        .unwrap();
                    return;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(10), hello_wait)
            .await
            .expect("runner.hello within 5s");
        Self { sink, stream }
    }

    async fn send_command(&mut self, method: &str, params: Value) {
        let notif = RpcNotification {
            method: method.to_string(),
            params: Some(params),
        };
        self.sink
            .send(Message::Text(serde_json::to_string(&notif).unwrap().into()))
            .await
            .expect("send command");
    }

    /// The hub's answer to the runner's `runner.session.state` request
    /// (H-08): it keeps the native session id the runner handed up.
    async fn answer_session_state(&mut self, frame: &AnyFrame) {
        if frame.method.as_deref() == Some("runner.session.state")
            && let Some(id) = frame.id.clone()
        {
            let resp = json!({"id": id, "result": {"ok": true, "key": "mockSessionId"}});
            self.sink
                .send(Message::Text(serde_json::to_string(&resp).unwrap().into()))
                .await
                .expect("answer session state");
        }
    }

    async fn read_frame(&mut self, timeout: Duration) -> Option<AnyFrame> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            match tokio::time::timeout(remaining, self.stream.next()).await {
                Ok(Some(Ok(Message::Text(text)))) => {
                    if let Ok(frame) = serde_json::from_str::<AnyFrame>(text.as_str()) {
                        return Some(frame);
                    }
                }
                Ok(Some(Ok(Message::Binary(_))))
                | Ok(Some(Ok(Message::Ping(_))))
                | Ok(Some(Ok(Message::Pong(_)))) => continue,
                _ => return None,
            }
        }
    }

    async fn recv_notification(&mut self, method: &str, timeout: Duration) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let frame = self.read_frame(remaining).await?;
            if frame.method.as_deref() == Some(method) {
                return Some(frame.params.unwrap_or(Value::Null));
            }
        }
    }

    async fn collect_output_until(
        &mut self,
        needle: &str,
        timeout: Duration,
    ) -> Result<String, String> {
        let deadline = tokio::time::Instant::now() + timeout;
        let mut acc = String::new();
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(format!(
                    "timeout waiting for `{needle}`; accumulated output: {acc:?}"
                ));
            }
            let Some(frame) = self.read_frame(remaining).await else {
                return Err(format!(
                    "connection closed waiting for `{needle}`; accumulated output: {acc:?}"
                ));
            };
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_TERMINAL_OUTPUT => {
                    let params = frame.params.unwrap_or(Value::Null);
                    let Some(data) = params.get("data").and_then(Value::as_str) else {
                        return Err(format!("terminal_output missing data: {params}"));
                    };
                    let bytes = STANDARD
                        .decode(data)
                        .map_err(|err| format!("terminal_output invalid base64: {err}"))?;
                    acc.push_str(&String::from_utf8_lossy(&bytes));
                    if acc.contains(needle) {
                        return Ok(acc);
                    }
                }
                Some(m) if m == methods::RUNNER_TERMINAL_ERROR => {
                    return Err(format!(
                        "terminal_error: {}",
                        frame.params.unwrap_or(Value::Null)
                    ));
                }
                Some(m) if m == methods::RUNNER_TERMINAL_EXIT => {
                    return Err(format!(
                        "terminal exited early: {}",
                        frame.params.unwrap_or(Value::Null)
                    ));
                }
                _ => {}
            }
        }
    }

    /// Send `hub.command.prompt` and collect events until its receipt.
    async fn run_prompt(
        &mut self,
        command_id: &str,
        session_id: &str,
        cwd: Option<String>,
    ) -> (Vec<BerryEvent>, RunnerCommandReceipt) {
        let params = PromptCommandParams {
            command_id: command_id.to_string(),
            session_id: session_id.to_string(),
            prompt: "hi".to_string(),
            client_message_id: None,
            cwd,
            attachments: None,
            session: None,
            turn_number: None,
            turn_id: None,
        };
        self.send_command(
            methods::HUB_COMMAND_PROMPT,
            serde_json::to_value(params).unwrap(),
        )
        .await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut events = Vec::new();
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timeout waiting for receipt {command_id}; events: {events:?}"
            );
            let frame = self
                .read_frame(remaining)
                .await
                .expect("frame before timeout");
            self.answer_session_state(&frame).await;
            match frame.method.as_deref() {
                Some(m) if m == methods::RUNNER_EVENT => {
                    let batch: RunnerEventBatch =
                        serde_json::from_value(frame.params.clone().unwrap_or(Value::Null))
                            .expect("RunnerEventBatch");
                    events.extend(batch.events);
                }
                Some(m) if m == methods::RUNNER_COMMAND_RECEIPT => {
                    let receipt: RunnerCommandReceipt =
                        serde_json::from_value(frame.params.unwrap_or(Value::Null))
                            .expect("RunnerCommandReceipt");
                    if receipt.command_id == command_id && receipt.state != "accepted" {
                        return (events, receipt);
                    }
                }
                _ => {}
            }
        }
    }
}

fn unique_temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);
    let unique = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-env-{tag}-{}-{nanos:x}-{unique:x}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn input_params(terminal_id: &str, text: &str) -> Value {
    json!({"terminalId": terminal_id, "data": STANDARD.encode(text)})
}

fn open_params(terminal_id: &str, cwd: Option<&Path>, shell: Option<&str>) -> Value {
    let mut value = json!({
        "terminalId": terminal_id,
        "sessionId": "s1",
        "cols": 80,
        "rows": 24,
    });
    if let Some(cwd) = cwd {
        value["cwd"] = json!(cwd.display().to_string());
    }
    if let Some(shell) = shell {
        value["shell"] = json!(shell);
    }
    value
}

fn mock_agent_path() -> String {
    if let Some(path) = option_env!("CARGO_BIN_EXE_berry-test-mock-agent")
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join("berry-test-mock-agent");
    assert!(
        candidate.exists(),
        "mock agent binary not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

fn test_config(addr: std::net::SocketAddr, agent_spec: String) -> RunnerConfig {
    RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-terminal-env-test".into(),
        agent_spec,
        cwd: None,
        heartbeat_ms: 25,
        permissions: PermissionMode::Defer,
        namespace: None,
        ..support::isolated()
    }
}

async fn start_runner(
    config: RunnerConfig,
) -> (
    tokio::task::JoinHandle<Result<(), String>>,
    CancellationToken,
) {
    let shutdown = CancellationToken::new();
    let token = shutdown.clone();
    let handle = tokio::spawn(async move { berry_runner::run_forever(config, token).await });
    (handle, shutdown)
}

async fn stop_runner(
    runner: tokio::task::JoinHandle<Result<(), String>>,
    shutdown: CancellationToken,
) {
    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(10), runner)
        .await
        .expect("runner stops")
        .expect("runner task ok");
    assert!(result.is_ok(), "runner loop error: {result:?}");
}

async fn connect_runner(
    agent_spec: String,
) -> (
    FakeHub,
    CancellationToken,
    tokio::task::JoinHandle<Result<(), String>>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (runner, shutdown) = start_runner(test_config(addr, agent_spec)).await;
    let hub = tokio::time::timeout(Duration::from_secs(10), FakeHub::accept(&listener))
        .await
        .expect("fake hub accepts runner");
    (hub, shutdown, runner)
}

#[tokio::test]
async fn terminal_and_prompt_env_hardening() {
    let root = unique_temp_dir("root");
    let sub = root.join("sub");
    std::fs::create_dir_all(&sub).expect("create sub dir");
    let outside = unique_temp_dir("outside");
    let sibling = root.with_file_name(format!(
        "{}-evil",
        root.file_name().expect("root name").to_string_lossy()
    ));
    std::fs::create_dir_all(&sibling).expect("create sibling dir");
    let root_str = root.display().to_string();
    let sub_str = sub.display().to_string();

    // ---------------- Phase 1: BERRY_RUNNER_TERMINAL_SHELL override ----------------
    // The configured shell (/bin/cat) is spawned and params.shell is ignored.
    // SAFETY: single test in this integration-test binary; no concurrent env
    // readers/writers (phases run sequentially).
    unsafe {
        std::env::set_var("BERRY_RUNNER_TERMINAL_SHELL", "/bin/cat");
        std::env::remove_var("BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS");
        std::env::remove_var("BERRY_RUNNER_OUTBOUND_QUEUE");
    }
    {
        let (mut hub, shutdown, runner) = connect_runner("acp:/bin/true".into()).await;
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_OPEN,
            open_params(
                "t-env-shell",
                Some(&root),
                Some("/definitely/not/a/shell-berry-xyz"),
            ),
        )
        .await;
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_INPUT,
            input_params("t-env-shell", "env-shell-ok\n"),
        )
        .await;
        hub.collect_output_until("env-shell-ok", Duration::from_secs(10))
            .await
            .expect("configured shell (/bin/cat) echoed input; params.shell ignored");
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_CLOSE,
            json!({"terminalId": "t-env-shell"}),
        )
        .await;
        let exit = hub
            .recv_notification(methods::RUNNER_TERMINAL_EXIT, Duration::from_secs(10))
            .await
            .expect("terminal_exit after close");
        assert_eq!(exit["terminalId"], "t-env-shell");
        stop_runner(runner, shutdown).await;
    }

    // ---------------- Phase 2: allowed roots for terminal cwd ----------------
    unsafe {
        std::env::set_var("BERRY_RUNNER_TERMINAL_SHELL", "/bin/sh");
        std::env::set_var("BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS", &root_str);
    }
    {
        let (mut hub, shutdown, runner) = connect_runner("acp:/bin/true".into()).await;

        // cwd inside the allowed root works.
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_OPEN,
            open_params("t-allowed", Some(&sub), Some("/bin/sh")),
        )
        .await;
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_INPUT,
            input_params("t-allowed", "echo ROOT-OK\n"),
        )
        .await;
        hub.collect_output_until("ROOT-OK", Duration::from_secs(10))
            .await
            .expect("terminal inside allowed root spawned");
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_CLOSE,
            json!({"terminalId": "t-allowed"}),
        )
        .await;
        let exit = hub
            .recv_notification(methods::RUNNER_TERMINAL_EXIT, Duration::from_secs(10))
            .await
            .expect("terminal_exit after close");
        assert_eq!(exit["terminalId"], "t-allowed");

        // cwd outside the allowed root is rejected before spawning.
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_OPEN,
            open_params("t-outside", Some(&outside), None),
        )
        .await;
        let err = hub
            .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
            .await
            .expect("terminal_error for cwd outside root");
        assert_eq!(err["terminalId"], "t-outside");
        assert!(
            err["message"]
                .as_str()
                .unwrap_or("")
                .contains("cwd not allowed"),
            "unexpected error message: {err}"
        );

        // Sibling directory sharing the root's string prefix is outside.
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_OPEN,
            open_params("t-sibling", Some(&sibling), None),
        )
        .await;
        let err = hub
            .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
            .await
            .expect("terminal_error for sibling cwd");
        assert_eq!(err["terminalId"], "t-sibling");
        assert!(
            err["message"]
                .as_str()
                .unwrap_or("")
                .contains("cwd not allowed"),
            "unexpected error message: {err}"
        );

        // Escaping via `..` is rejected.
        let escape = sub.join("..").join("..");
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_OPEN,
            open_params("t-escape", Some(&escape), None),
        )
        .await;
        let err = hub
            .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
            .await
            .expect("terminal_error for escaping cwd");
        assert_eq!(err["terminalId"], "t-escape");
        assert!(
            err["message"]
                .as_str()
                .unwrap_or("")
                .contains("cwd not allowed"),
            "unexpected error message: {err}"
        );

        // Non-existent directory is rejected.
        let missing = root.join("does-not-exist");
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_OPEN,
            open_params("t-missing", Some(&missing), None),
        )
        .await;
        let err = hub
            .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
            .await
            .expect("terminal_error for missing cwd");
        assert_eq!(err["terminalId"], "t-missing");
        assert!(
            err["message"]
                .as_str()
                .unwrap_or("")
                .contains("cwd not allowed"),
            "unexpected error message: {err}"
        );

        stop_runner(runner, shutdown).await;
    }

    // ---------------- Phase 3: bad configured shell -> terminal_error ----------------
    unsafe {
        std::env::set_var(
            "BERRY_RUNNER_TERMINAL_SHELL",
            "/definitely/not/a/shell-berry-xyz",
        );
        std::env::remove_var("BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS");
    }
    {
        let (mut hub, shutdown, runner) = connect_runner("acp:/bin/true".into()).await;
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_OPEN,
            open_params("t-bad-shell", Some(&root), None),
        )
        .await;
        let err = hub
            .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(10))
            .await
            .expect("terminal_error for unspawnable configured shell");
        assert_eq!(err["terminalId"], "t-bad-shell");
        assert!(
            err["message"]
                .as_str()
                .unwrap_or("")
                .contains("spawn shell"),
            "unexpected error message: {err}"
        );
        stop_runner(runner, shutdown).await;
    }

    // ---------------- Phase 4: allowed roots bound prompt cwd ----------------
    unsafe {
        std::env::remove_var("BERRY_RUNNER_TERMINAL_SHELL");
        std::env::set_var("BERRY_RUNNER_TERMINAL_ALLOWED_ROOTS", &root_str);
    }
    {
        let agent_spec = format!("acp:{}", mock_agent_path());
        let (mut hub, shutdown, runner) = connect_runner(agent_spec).await;

        // Disallowed prompt cwd -> error.occurred + failed receipt, agent not run.
        let (events, receipt) = hub
            .run_prompt("cmd-out", "sess-out", Some(outside.display().to_string()))
            .await;
        assert_eq!(receipt.state, "failed", "receipt: {receipt:?}");
        let error_text = receipt
            .error
            .as_ref()
            .map(|e| e.message.clone())
            .unwrap_or_default();
        assert!(
            error_text.contains("cwd not allowed"),
            "unexpected receipt error: {receipt:?}"
        );
        let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
        assert!(types.contains(&"error.occurred"), "types: {types:?}");
        assert_eq!(types.last(), Some(&"turn.ended"), "types: {types:?}");
        assert!(
            !types.contains(&"message.settled"),
            "agent must not have run for a disallowed cwd: {types:?}"
        );
        let error_event = events
            .iter()
            .find_map(|e| match &e.payload {
                BerryEventPayload::ErrorOccurred { error } => Some(error.message.clone()),
                _ => None,
            })
            .expect("error.occurred emitted");
        assert!(
            error_event.contains("cwd not allowed"),
            "unexpected error.occurred message: {error_event}"
        );

        // Allowed prompt cwd -> turn completes normally.
        let (events, receipt) = hub
            .run_prompt("cmd-in", "sess-in", Some(sub_str.clone()))
            .await;
        assert_eq!(receipt.state, "applied", "receipt: {receipt:?}");
        let types: Vec<&str> = events.iter().map(|e| e.payload.type_name()).collect();
        assert!(types.contains(&"message.settled"), "types: {types:?}");
        assert_eq!(types.last(), Some(&"turn.ended"), "types: {types:?}");

        stop_runner(runner, shutdown).await;
    }

    let _ = std::fs::remove_dir_all(&root);
    let _ = std::fs::remove_dir_all(&outside);
    let _ = std::fs::remove_dir_all(&sibling);
}
