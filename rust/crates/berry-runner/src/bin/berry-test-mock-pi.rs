//! Minimal Pi RPC mock used by berry-runner tests.
//!
//! Reads Pi RPC commands (`{id, type, ...}` JSON lines) from stdin and writes
//! responses / flat Pi events (`{type, ...}` JSON lines) to stdout, matching
//! the legacy Pi wire vocabulary (`cli/src/pi/types.ts`):
//! - `get_state` -> `{type:"response", id, command:"get_state", success:true, data:{...}}`
//! - `prompt` -> responds `{type:"response", id, command:"prompt", success:true, data:{disposition:"started"}}`
//!   then emits a fixed stream (optionally paced by `--delay-ms <ms>`):
//!   `message_start`, `message_update` thinking_delta ("Let me think."),
//!   `message_update` text_delta ("Hello " + "pi"), `message_end` (assistant
//!   content blocks), `tool_execution_start`/`tool_execution_update`/
//!   `tool_execution_end` (bash, exit 0), `turn_end` (stopReason "stop" +
//!   usage), `agent_end`, `agent_settled`.
//! - `abort` (with or without id) -> cancels the active turn (stops further
//!   output and emits a cancelled `turn_end {stopReason:"aborted"}` +
//!   `agent_end`), answers `{success:true}` and writes the `--abort-marker`
//!   file when given so tests can prove the RPC reached the mock.
//! - `get_available_models` / `get_commands` -> empty success responses.
//! - unknown commands with an id -> `{success:false, error:"unknown command: ..."}`.
//!
//! Unknown positional args (e.g. `--mode`, `rpc`) are ignored.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

type Writer = Arc<AsyncMutex<tokio::io::BufWriter<tokio::io::Stdout>>>;

struct Active {
    turn_id: String,
    cancel: CancellationToken,
}

struct Options {
    delay_ms: u64,
    abort_marker: Option<String>,
    extras: Vec<Value>,
    /// Write the process argv (JSON array) to this path at startup.
    argv_marker: Option<String>,
    /// Copy the content of the `--extension <file>` given to Pi into this
    /// path at startup (the file itself is removed when the turn is over).
    extension_marker: Option<String>,
    /// Session id reported by `get_state` when `--session` was not passed.
    session_id: String,
    /// `--session <id>` value (resumed session id) when passed.
    resumed_session: Option<String>,
}

async fn write_line(writer: &Writer, value: &Value) {
    let mut guard = writer.lock().await;
    if let Ok(text) = serde_json::to_string(value) {
        let _ = guard.write_all(text.as_bytes()).await;
        let _ = guard.write_all(b"\n").await;
        let _ = guard.flush().await;
    }
}

async fn respond(
    writer: &Writer,
    id: Option<&Value>,
    command: &str,
    success: bool,
    data: Option<Value>,
    error: Option<&str>,
) {
    let mut obj = json!({
        "type": "response",
        "command": command,
        "success": success,
    });
    if let Some(id) = id {
        obj["id"] = id.clone();
    }
    if let Some(data) = data {
        obj["data"] = data;
    }
    if let Some(error) = error {
        obj["error"] = Value::String(error.to_string());
    }
    write_line(writer, &obj).await;
}

async fn emit(writer: &Writer, value: Value) {
    write_line(writer, &value).await;
}

fn scenario_events(flag: &str) -> Vec<Value> {
    match flag {
        "--retry" => vec![
            json!({
                "type": "auto_retry_start",
                "attempt": 1,
                "maxAttempts": 3,
                "delayMs": 100,
                "errorMessage": "429 Too Many Requests"
            }),
            json!({
                "type": "auto_retry_end",
                "success": true,
                "attempt": 1
            }),
        ],
        "--notice" => vec![json!({
            "type": "extension_ui_request",
            "id": "n1",
            "method": "notify",
            "message": "Heads up",
            "notifyType": "warning"
        })],
        "--compaction" => vec![
            json!({"type": "compaction_start", "reason": "manual"}),
            json!({
                "type": "compaction_end",
                "reason": "manual",
                "aborted": false,
                "willRetry": false,
                "summary": "brief",
                "estimatedTokensAfter": 42
            }),
        ],
        "--goal" => vec![
            json!({
                "type": "tool_execution_start",
                "toolCallId": "goal-1",
                "toolName": "create_goal",
                "args": {"objective": "ship"}
            }),
            json!({
                "type": "tool_execution_end",
                "toolCallId": "goal-1",
                "toolName": "create_goal",
                "result": {"content": [{"type": "text", "text": "{\"goal\":{\"objective\":\"ship\",\"status\":\"active\"}}"}]},
                "isError": false
            }),
        ],
        "--subagent" => vec![
            json!({
                "type": "tool_execution_start",
                "toolCallId": "task-1",
                "toolName": "task",
                "args": {"description": "Explore", "prompt": "find it", "subagent_type": "Explore"}
            }),
            json!({
                "type": "tool_execution_end",
                "toolCallId": "task-1",
                "toolName": "task",
                "result": {"content": [{"type": "text", "text": "found it"}]},
                "isError": false
            }),
        ],
        "--background" => vec![
            json!({
                "type": "tool_execution_start",
                "toolCallId": "bg-1",
                "toolName": "bash",
                "args": {"command": "sleep 10", "run_in_background": true}
            }),
            json!({
                "type": "tool_execution_end",
                "toolCallId": "bg-1",
                "toolName": "bash",
                "result": "Command running in background with ID: pi_bg_1",
                "isError": false
            }),
        ],
        _ => vec![],
    }
}

fn parse_args() -> Options {
    let mut options = Options {
        delay_ms: 0,
        abort_marker: None,
        extras: Vec::new(),
        argv_marker: None,
        extension_marker: None,
        session_id: "mock-pi-session-1".to_string(),
        resumed_session: None,
    };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--delay-ms" => {
                if let Some(v) = args.next() {
                    options.delay_ms = v.parse().unwrap_or(0);
                }
            }
            "--abort-marker" => {
                options.abort_marker = args.next();
            }
            "--argv-marker" => {
                options.argv_marker = args.next();
            }
            "--extension-marker" => {
                options.extension_marker = args.next();
            }
            "--session" => {
                options.resumed_session = args.next();
            }
            "--session-id" => {
                if let Some(v) = args.next() {
                    options.session_id = v;
                }
            }
            "--model" => {
                // Consumed so the model id is not mistaken for a scenario flag.
                let _ = args.next();
            }
            other => {
                if let Some(v) = other.strip_prefix("--delay-ms=") {
                    options.delay_ms = v.parse().unwrap_or(0);
                } else if let Some(v) = other.strip_prefix("--abort-marker=") {
                    options.abort_marker = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--argv-marker=") {
                    options.argv_marker = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--extension-marker=") {
                    options.extension_marker = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--session=") {
                    options.resumed_session = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--session-id=") {
                    options.session_id = v.to_string();
                } else if let Some(v) = other.strip_prefix("--model=") {
                    let _ = v;
                } else {
                    options.extras.extend(scenario_events(other));
                }
            }
        }
    }
    options
}

async fn wait_or_cancel(delay: Duration, cancel: &CancellationToken) -> bool {
    if cancel.is_cancelled() {
        return false;
    }
    if delay.is_zero() {
        return true;
    }
    tokio::select! {
        _ = cancel.cancelled() => false,
        _ = tokio::time::sleep(delay) => !cancel.is_cancelled(),
    }
}

/// The normal (non-cancelled) event stream for one prompt.
fn turn_events(extras: &[Value]) -> Vec<Value> {
    let args = json!({"command": "echo Hello pi"});
    let result = json!({
        "content": [{"type": "text", "text": "Hello pi\n"}],
        "details": {"exitCode": 0}
    });
    let mut events = vec![
        json!({
            "type": "message_start",
            "message": {"role": "assistant", "content": []}
        }),
        json!({
            "type": "message_update",
            "assistantMessageEvent": {
                "type": "thinking_delta",
                "contentIndex": 0,
                "delta": "Let me think."
            }
        }),
        json!({
            "type": "message_update",
            "assistantMessageEvent": {
                "type": "text_delta",
                "contentIndex": 1,
                "delta": "Hello "
            }
        }),
        json!({
            "type": "message_update",
            "assistantMessageEvent": {
                "type": "text_delta",
                "contentIndex": 1,
                "delta": "pi"
            }
        }),
        json!({
            "type": "message_end",
            "message": {
                "role": "assistant",
                "content": [
                    {"type": "thinking", "thinking": "Let me think."},
                    {"type": "text", "text": "Hello pi"}
                ],
                "stopReason": "stop"
            }
        }),
        json!({
            "type": "tool_execution_start",
            "toolCallId": "call-1",
            "toolName": "bash",
            "args": args
        }),
        json!({
            "type": "tool_execution_update",
            "toolCallId": "call-1",
            "toolName": "bash",
            "args": args,
            "partialResult": {"line": "Hello pi"}
        }),
        json!({
            "type": "tool_execution_end",
            "toolCallId": "call-1",
            "toolName": "bash",
            "result": result,
            "isError": false
        }),
        json!({
            "type": "turn_end",
            "message": {
                "role": "assistant",
                "stopReason": "stop",
                "usage": {
                    "input": 12,
                    "output": 3,
                    "cacheRead": 2,
                    "cacheWrite": 1,
                    "totalTokens": 15,
                    "cost": 0.0001
                }
            },
            "toolResults": []
        }),
        json!({"type": "agent_end", "messages": [], "willRetry": false}),
        json!({"type": "agent_settled"}),
    ];
    let settled_tail = events.split_off(events.len() - 2);
    events.extend(extras.iter().cloned());
    events.extend(settled_tail);
    events
}

#[tokio::main]
async fn main() {
    let options = parse_args();
    if let Some(marker) = options.argv_marker.as_deref() {
        let argv: Vec<String> = std::env::args().skip(1).collect();
        if let Ok(text) = serde_json::to_string(&argv) {
            let _ = std::fs::write(marker, text);
        }
    }
    if let Some(marker) = options.extension_marker.as_deref() {
        let argv: Vec<String> = std::env::args().skip(1).collect();
        if let Some(path) = argv
            .iter()
            .position(|arg| arg == "--extension")
            .and_then(|pos| argv.get(pos + 1))
            && let Ok(content) = std::fs::read_to_string(path)
        {
            let _ = std::fs::write(marker, content);
        }
    }
    let reported_session_id = options
        .resumed_session
        .clone()
        .unwrap_or_else(|| options.session_id.clone());
    let writer: Writer = Arc::new(AsyncMutex::new(tokio::io::BufWriter::new(
        tokio::io::stdout(),
    )));
    let active: Arc<StdMutex<Option<Active>>> = Arc::new(StdMutex::new(None));
    let next_turn = Arc::new(AtomicU64::new(0));
    let abort_marker = Arc::new(options.abort_marker.clone());

    let stdin = tokio::io::stdin();
    let mut reader = BufReader::new(stdin);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let value: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let command = value
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let id = value.get("id").cloned();
        match command.as_str() {
            "get_state" => {
                respond(
                    &writer,
                    id.as_ref(),
                    "get_state",
                    true,
                    Some(json!({
                        "model": {"id": "mock-model", "provider": "mock"},
                        "sessionId": reported_session_id,
                        "thinkingLevel": "medium",
                        "isStreaming": false
                    })),
                    None,
                )
                .await;
            }
            "get_available_models" => {
                respond(
                    &writer,
                    id.as_ref(),
                    "get_available_models",
                    true,
                    Some(json!({
                        "models": [
                            {"id": "mock-model", "provider": "mock"}
                        ]
                    })),
                    None,
                )
                .await;
            }
            "get_commands" => {
                respond(
                    &writer,
                    id.as_ref(),
                    "get_commands",
                    true,
                    Some(json!({"commands": []})),
                    None,
                )
                .await;
            }
            "prompt" => {
                let message = value
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let n = next_turn.fetch_add(1, Ordering::SeqCst) + 1;
                let turn_id = format!("mock-pi-turn-{n}");
                // Acknowledge acceptance, then stream the turn.
                respond(
                    &writer,
                    id.as_ref(),
                    "prompt",
                    true,
                    Some(json!({"disposition": "started"})),
                    None,
                )
                .await;
                let cancel = CancellationToken::new();
                {
                    let mut guard = active.lock().unwrap();
                    if let Some(previous) = guard.take() {
                        previous.cancel.cancel();
                    }
                    *guard = Some(Active {
                        turn_id: turn_id.clone(),
                        cancel: cancel.clone(),
                    });
                }
                let writer_task = writer.clone();
                let active_task = active.clone();
                let delay = Duration::from_millis(options.delay_ms);
                let extras = options.extras.clone();
                tokio::spawn(async move {
                    let mut cancelled = false;
                    for event in turn_events(&extras) {
                        if !wait_or_cancel(delay, &cancel).await {
                            cancelled = true;
                            break;
                        }
                        emit(&writer_task, event).await;
                        if cancel.is_cancelled() {
                            cancelled = true;
                            break;
                        }
                    }
                    if cancelled || cancel.is_cancelled() {
                        // Cancelled terminal: stop output, report aborted and end
                        // the agent lifecycle so the adapter can settle partials.
                        emit(
                            &writer_task,
                            json!({
                                "type": "turn_end",
                                "message": {
                                    "role": "assistant",
                                    "stopReason": "aborted"
                                }
                            }),
                        )
                        .await;
                        emit(
                            &writer_task,
                            json!({"type": "agent_end", "messages": [], "willRetry": false}),
                        )
                        .await;
                    }
                    let _ = message;
                    let mut guard = active_task.lock().unwrap();
                    let same = guard
                        .as_ref()
                        .map(|a| a.turn_id == turn_id)
                        .unwrap_or(false);
                    if same {
                        *guard = None;
                    }
                });
            }
            "abort" => {
                if let Some(marker) = abort_marker.as_ref() {
                    let _ = std::fs::write(marker, "aborted\n");
                }
                let token = {
                    let guard = active.lock().unwrap();
                    guard.as_ref().map(|a| a.cancel.clone())
                };
                respond(
                    &writer,
                    id.as_ref(),
                    "abort",
                    true,
                    Some(json!({"ok": true})),
                    None,
                )
                .await;
                if let Some(token) = token {
                    token.cancel();
                }
            }
            "" => {}
            other => {
                if let Some(id) = id.as_ref() {
                    respond(
                        &writer,
                        Some(id),
                        other,
                        false,
                        None,
                        Some(&format!("unknown command: {other}")),
                    )
                    .await;
                }
            }
        }
    }
}
