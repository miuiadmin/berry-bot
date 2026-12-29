//! Shared helpers for berry-runner integration tests (fake hub primitives,
//! and runners started on nothing but what the test says).
//!
//! # What a test inherits
//!
//! The agent processes that run these tests on a developer's machine are
//! started by a Berry runner, and inherit its configuration: the runner's
//! token, its hub, its state directory and its spool (`BERRY_*`). A runner
//! started by a test from that environment opens the live runner's spool
//! and state: what the live runner had not yet delivered goes to the hub
//! the test named and is taken for delivered, and the live runner's
//! attachments are swept at its start (2026-12-29). So a test hands a
//! runner everything explicitly: a
//! [`RunnerConfig`] on [`isolated`], a process on [`runner_command`], an
//! environment on [`env_of`]. What inherits is never read.
//!
//! The gate (`rust/scripts/check.sh`) runs the tests without any `BERRY_*` but
//! its own, as CI does; these helpers are what makes a single test run from a
//! session mean the same.

#![allow(dead_code)]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use berry_protocol::AnyFrame;
use berry_runner::RunnerConfig;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;

pub type Ws = tokio_tungstenite::WebSocketStream<TcpStream>;

static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

pub fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "berry-runner-it-{tag}-{}-{nanos:x}-{seq}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// An environment of just the named variables: what a function taking an
/// environment is handed in a test, in place of the process's own.
pub fn env_of<'a>(names: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + use<'a> {
    move |name: &str| {
        names
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.to_string())
    }
}

/// The rest of a [`RunnerConfig`] for a runner a test starts in its own
/// process: the defaults, on a state directory of the test's own. Without a
/// state directory a runner keeps the sessions' "always allow" rules in the
/// user's default place — beside a live runner's on the machine that runs
/// one. The spool stays off unless the test names one.
pub fn isolated() -> RunnerConfig {
    RunnerConfig {
        state_dir: Some(temp_dir("runner").join("state")),
        ..RunnerConfig::default()
    }
}

/// The runner's own binary, to be started by a test: on an environment of
/// the test's choosing, for nothing of this process's `BERRY_*` is inherited
/// (see the module's header). What the test wants it to have, it sets.
pub fn runner_command() -> tokio::process::Command {
    let mut command = tokio::process::Command::new(runner_bin());
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("BERRY_") {
            command.env_remove(name);
        }
    }
    command
}

/// Where cargo put the runner's binary for this test run.
pub fn runner_bin() -> String {
    mock_bin(option_env!("CARGO_BIN_EXE_berry-runner"), "berry-runner")
}

pub fn mock_bin(env_value: Option<&str>, name: &str) -> String {
    if let Some(path) = env_value
        && Path::new(path).exists()
    {
        return path.to_string();
    }
    let exe = std::env::current_exe().expect("current exe");
    let deps = exe.parent().expect("deps dir");
    let debug = deps.parent().expect("debug dir");
    let candidate = debug.join(name);
    assert!(
        candidate.exists(),
        "binary {name} not found at {} (run `cargo build --bins -p berry-runner` first)",
        candidate.display()
    );
    candidate.to_string_lossy().to_string()
}

pub fn mock_agent_path() -> String {
    mock_bin(
        option_env!("CARGO_BIN_EXE_berry-test-mock-agent"),
        "berry-test-mock-agent",
    )
}

pub fn mock_codex_path() -> String {
    mock_bin(
        option_env!("CARGO_BIN_EXE_berry-test-mock-codex"),
        "berry-test-mock-codex",
    )
}

pub fn mock_pi_path() -> String {
    mock_bin(
        option_env!("CARGO_BIN_EXE_berry-test-mock-pi"),
        "berry-test-mock-pi",
    )
}

pub async fn accept_ws(listener: &TcpListener) -> Ws {
    let (tcp, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
        .await
        .expect("accept runner")
        .expect("accept ok");
    tokio::time::timeout(Duration::from_secs(5), tokio_tungstenite::accept_async(tcp))
        .await
        .expect("ws handshake timeout")
        .expect("ws handshake")
}

pub async fn send_value(ws: &mut Ws, value: &Value) {
    let text = serde_json::to_string(value).expect("serialize");
    ws.send(Message::Text(text.into())).await.expect("ws send");
}

pub async fn next_frame(ws: &mut Ws) -> Option<AnyFrame> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Text(text))) => {
                let text = text.to_string();
                if let Ok(frame) = serde_json::from_str::<AnyFrame>(&text) {
                    return Some(frame);
                }
            }
            Some(Ok(Message::Binary(bytes))) => {
                if let Ok(text) = std::str::from_utf8(&bytes)
                    && let Ok(frame) = serde_json::from_str::<AnyFrame>(text)
                {
                    return Some(frame);
                }
            }
            Some(Ok(Message::Ping(payload))) => {
                let _ = ws.send(Message::Pong(payload)).await;
            }
            Some(Ok(Message::Close(_))) | None => return None,
            Some(Ok(_)) => {}
            Some(Err(_)) => return None,
        }
    }
}

/// The hub's answer to a runner's `runner.session.state` request (H-08): it
/// keeps the native session id the runner handed up. Not such a request —
/// a notification, or any other frame — and nothing is sent.
pub async fn answer_session_state(ws: &mut Ws, frame: &AnyFrame) {
    if frame.method.as_deref() == Some("runner.session.state")
        && let Some(id) = frame.id.clone()
    {
        send_value(
            ws,
            &json!({"id": id, "result": {"ok": true, "key": "mockSessionId"}}),
        )
        .await;
    }
}

/// Read `runner.hello` and answer with a welcome-shaped result.
pub async fn handshake(ws: &mut Ws) -> Value {
    loop {
        let Some(frame) = next_frame(ws).await else {
            panic!("runner closed before hello");
        };
        if frame.method.as_deref() == Some("runner.hello") {
            let id = frame.id.clone().expect("hello id");
            send_value(
                ws,
                &json!({
                    "id": id,
                    "result": {"hubVersion": "fake-hub", "protocolVersion": 1, "apiVersion": 1}
                }),
            )
            .await;
            return frame.params.unwrap_or(Value::Null);
        }
    }
}

pub fn prompt_frame(command_id: &str, session_id: &str, prompt: &str) -> Value {
    json!({
        "method": "hub.command.prompt",
        "params": {"commandId": command_id, "sessionId": session_id, "prompt": prompt}
    })
}

pub fn receipt_state(frame: &AnyFrame) -> Option<(String, String, Option<Value>)> {
    if frame.method.as_deref() != Some("runner.command.receipt") {
        return None;
    }
    let params = frame.params.clone().unwrap_or(Value::Null);
    let command_id = params["commandId"].as_str().unwrap_or("").to_string();
    let state = params["state"].as_str().unwrap_or("").to_string();
    let error = params.get("error").cloned();
    Some((command_id, state, error))
}
