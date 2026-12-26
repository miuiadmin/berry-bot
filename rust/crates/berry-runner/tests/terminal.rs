//! Integration tests for the runner terminal / PTY manager against a fake
//! hub WebSocket: real shells are spawned through `portable-pty`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use berry_protocol::protocol::methods;
use berry_protocol::{AnyFrame, RpcNotification, RpcResponse, RunnerHello};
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

/// Fake hub side of one runner connection.
struct FakeHub {
    sink: SplitSink<ServerWs, Message>,
    stream: SplitStream<ServerWs>,
    hello: RunnerHello,
}

impl FakeHub {
    async fn accept(listener: &TcpListener) -> Self {
        let (tcp, _) = listener.accept().await.expect("accept runner");
        let ws = tokio_tungstenite::accept_async(tcp)
            .await
            .expect("ws handshake");
        let (mut sink, mut stream) = ws.split();

        // Expect `runner.hello` as an RpcRequest and answer with a HubWelcome.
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
                    let hello: RunnerHello =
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
                    return hello;
                }
            }
        };
        let hello = tokio::time::timeout(Duration::from_secs(10), hello_wait)
            .await
            .expect("runner.hello within 5s");
        Self {
            sink,
            stream,
            hello,
        }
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

    /// Wait for a runner notification with `method` (skipping heartbeats).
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

    /// Accumulate decoded `runner.terminal_output` until `needle` appears.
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
}

fn test_config(addr: std::net::SocketAddr) -> RunnerConfig {
    RunnerConfig {
        hub_url: format!("ws://{addr}/ws/v1/runner"),
        token: "test-token".into(),
        machine_id: "machine-terminal-test".into(),
        // Constructs the ACP adapter lazily (never spawned: this test only
        // drives the terminal channel).
        agent_spec: "acp:/bin/true".into(),
        cwd: None,
        heartbeat_ms: 25,
        permissions: PermissionMode::Defer,
        namespace: None,
        ..Default::default()
    }
}

fn unique_temp_dir(tag: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    static NEXT_TMP: AtomicU64 = AtomicU64::new(0);
    let unique = NEXT_TMP.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-term-{tag}-{}-{nanos:x}-{unique:x}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir.to_string_lossy().to_string()
}

fn input_params(terminal_id: &str, text: &str) -> Value {
    json!({"terminalId": terminal_id, "data": STANDARD.encode(text)})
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

#[tokio::test]
async fn runner_terminal_pty_roundtrip() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (runner, shutdown) = start_runner(test_config(addr)).await;

    let mut hub = tokio::time::timeout(Duration::from_secs(10), FakeHub::accept(&listener))
        .await
        .expect("fake hub accepts runner");
    // Runner advertises terminal capability in hello.
    let caps = hub.hello.capabilities.clone().expect("capabilities");
    assert_eq!(caps["terminal"], true);
    assert_eq!(caps["streaming"], true);

    let cwd = unique_temp_dir("roundtrip");

    // Open a real PTY in the temp dir. The client-supplied `shell` is
    // ignored (H-01); the runner spawns BERRY_RUNNER_TERMINAL_SHELL >
    // $SHELL > /bin/sh. Passing a bogus value proves it is never executed.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_OPEN,
        json!({
            "terminalId": "t1",
            "sessionId": "s1",
            "cols": 80,
            "rows": 24,
            "cwd": cwd,
            "shell": "/definitely/not/a/shell-berry-xyz"
        }),
    )
    .await;
    // Run a command whose result is not present in the echoed input line.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        input_params("t1", "echo B8D-$((11111+22222))\n"),
    )
    .await;
    hub.collect_output_until("B8D-33333", Duration::from_secs(10))
        .await
        .expect("shell echoed command output");

    // Resize then verify the kernel window size changed via `stty size`.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_RESIZE,
        json!({"terminalId": "t1", "cols": 100, "rows": 30}),
    )
    .await;
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        input_params("t1", "stty size\n"),
    )
    .await;
    hub.collect_output_until("30 100", Duration::from_secs(10))
        .await
        .expect("PTY resized to 30 rows x 100 cols");

    // Close kills the child; the reader thread reports runner.terminal_exit.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_CLOSE,
        json!({"terminalId": "t1"}),
    )
    .await;
    let exit = hub
        .recv_notification(methods::RUNNER_TERMINAL_EXIT, Duration::from_secs(10))
        .await
        .expect("runner.terminal_exit after close");
    assert_eq!(exit["terminalId"], "t1");
    assert!(
        exit["exitCode"].is_i64() || exit["signal"].is_string(),
        "exit should carry an exit code or signal: {exit}"
    );

    // Unknown terminal id on input -> runner.terminal_error.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        input_params("t1", "after-close\n"),
    )
    .await;
    let err = hub
        .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
        .await
        .expect("runner.terminal_error for closed terminal");
    assert_eq!(err["terminalId"], "t1");
    assert!(
        err["message"]
            .as_str()
            .unwrap_or("")
            .contains("unknown terminal"),
        "unexpected error message: {err}"
    );

    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(10), runner)
        .await
        .expect("runner stops")
        .expect("runner task ok");
    assert!(result.is_ok(), "runner loop error: {result:?}");
    let _ = std::fs::remove_dir_all(&cwd);
}

#[tokio::test]
async fn runner_terminal_errors_and_duplicate_open() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (runner, shutdown) = start_runner(test_config(addr)).await;
    let mut hub = tokio::time::timeout(Duration::from_secs(10), FakeHub::accept(&listener))
        .await
        .expect("fake hub accepts runner");

    // Client-supplied shell is ignored (H-01): opening with a bogus shell
    // still spawns the configured shell and the terminal works.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_OPEN,
        json!({
            "terminalId": "t1",
            "sessionId": "s1",
            "cols": 80,
            "rows": 24,
            "shell": "/definitely/not/a/shell-berry-xyz"
        }),
    )
    .await;
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        input_params("t1", "echo IGN-123\n"),
    )
    .await;
    hub.collect_output_until("IGN-123", Duration::from_secs(10))
        .await
        .expect("bogus client shell was ignored; configured shell ran");

    // Duplicate open of the same id -> runner.terminal_error.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_OPEN,
        json!({
            "terminalId": "t1",
            "sessionId": "s1",
            "cols": 80,
            "rows": 24,
            "shell": "/bin/sh"
        }),
    )
    .await;
    let err = hub
        .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
        .await
        .expect("runner.terminal_error for duplicate open");
    assert_eq!(err["terminalId"], "t1");
    assert!(
        err["message"]
            .as_str()
            .unwrap_or("")
            .contains("already exists"),
        "unexpected error message: {err}"
    );

    // Invalid base64 input -> runner.terminal_error (not a crash).
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        json!({"terminalId": "t1", "data": "!!!not-base64!!!"}),
    )
    .await;
    let err = hub
        .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
        .await
        .expect("runner.terminal_error for invalid base64");
    assert_eq!(err["terminalId"], "t1");
    assert!(
        err["message"].as_str().unwrap_or("").contains("base64"),
        "unexpected error message: {err}"
    );

    // Close cleans up the valid terminal.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_CLOSE,
        json!({"terminalId": "t1"}),
    )
    .await;
    let exit = hub
        .recv_notification(methods::RUNNER_TERMINAL_EXIT, Duration::from_secs(10))
        .await
        .expect("exit after close");
    assert_eq!(exit["terminalId"], "t1");

    // Unknown terminal id on input -> runner.terminal_error.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        input_params("nope", "x\n"),
    )
    .await;
    let err = hub
        .recv_notification(methods::RUNNER_TERMINAL_ERROR, Duration::from_secs(2))
        .await
        .expect("runner.terminal_error for unknown input");
    assert_eq!(err["terminalId"], "nope");
    assert!(
        err["message"]
            .as_str()
            .unwrap_or("")
            .contains("unknown terminal"),
        "unexpected error message: {err}"
    );

    shutdown.cancel();
    let _ = tokio::time::timeout(Duration::from_secs(10), runner)
        .await
        .expect("runner stops")
        .expect("runner task ok");
}

#[tokio::test]
async fn runner_terminal_connection_drop_kills_pty() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (runner, shutdown) = start_runner(test_config(addr)).await;
    let mut hub = tokio::time::timeout(Duration::from_secs(10), FakeHub::accept(&listener))
        .await
        .expect("fake hub accepts runner");

    // The configured shell echoes the command output inside the PTY.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_OPEN,
        json!({
            "terminalId": "t-live",
            "sessionId": "s1",
            "cols": 80,
            "rows": 24
        }),
    )
    .await;
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        input_params("t-live", "echo ping-term\n"),
    )
    .await;
    hub.collect_output_until("ping-term", Duration::from_secs(10))
        .await
        .expect("shell echoed input");

    // Cancelling the runner shutdown path closes the connection and kills the
    // live PTY (`TerminalManager::close_all`) without hanging.
    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(10), runner)
        .await
        .expect("runner stops with live terminal")
        .expect("runner task ok");
    assert!(result.is_ok(), "runner loop error: {result:?}");
}

#[tokio::test]
async fn runner_terminal_slow_stdin_consumer_does_not_block_hub_commands() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (runner, shutdown) = start_runner(test_config(addr)).await;
    let mut hub = tokio::time::timeout(Duration::from_secs(10), FakeHub::accept(&listener))
        .await
        .expect("fake hub accepts runner");

    // Open a shell and hand the PTY to a child that never reads stdin.
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_OPEN,
        json!({
            "terminalId": "t-block",
            "sessionId": "s1",
            "cols": 80,
            "rows": 24
        }),
    )
    .await;
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_INPUT,
        input_params("t-block", "exec sleep 5\n"),
    )
    .await;
    // Give the shell a moment to `exec sleep 5` before flooding input
    // (generous under parallel test / machine load).
    tokio::time::sleep(Duration::from_millis(250)).await;

    // Flood far more input than the PTY input buffer + writer queue can hold
    // (72 × 16 KiB = 1.1 MiB). The dedicated writer thread blocks in
    // write_all; the async event loop must stay responsive (M-06).
    let encoded = STANDARD.encode("A".repeat(16 * 1024).as_bytes());
    for _ in 0..72 {
        hub.send_command(
            methods::HUB_COMMAND_TERMINAL_INPUT,
            json!({"terminalId": "t-block", "data": encoded}),
        )
        .await;
    }

    let started = tokio::time::Instant::now();
    hub.send_command(
        methods::HUB_COMMAND_TERMINAL_CLOSE,
        json!({"terminalId": "t-block"}),
    )
    .await;
    let exit = tokio::time::timeout(
        Duration::from_secs(5),
        hub.recv_notification(methods::RUNNER_TERMINAL_EXIT, Duration::from_secs(5)),
    )
    .await
    .expect("terminal_close must be handled promptly even with a blocked PTY writer")
    .expect("runner.terminal_exit after close");
    assert_eq!(exit["terminalId"], "t-block");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "close took {:?}; event loop was blocked by terminal input",
        started.elapsed()
    );

    shutdown.cancel();
    let result = tokio::time::timeout(Duration::from_secs(3), runner)
        .await
        .expect("runner stops with blocked PTY writer")
        .expect("runner task ok");
    assert!(result.is_ok(), "runner loop error: {result:?}");
}
