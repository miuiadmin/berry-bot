//! Minimal ACP mock agent used by berry-runner tests.
//!
//! Reads JSON-RPC 2.0 requests (one JSON per line) from stdin and writes
//! responses / `session/update` notifications to stdout. Supports:
//! - `initialize` -> `{"protocolVersion":1,"agentCapabilities":{"loadSession":false}}`
//! - `session/new` -> `{"sessionId":"mock-session-1"}`
//! - `session/prompt` -> emits a fixed stream of updates (optionally slowed by
//!   `--delay-ms <ms>`), then responds `{"stopReason":"end_turn"}`
//! - notification `session/cancel` -> cancels the active prompt for that
//!   session, stopping further updates and responding `{"stopReason":"cancelled"}`
//! - `session/set_mode` -> accepts any `modeId`, responds `{}` and emits a
//!   `current_mode_update` session update (observable applied mode)
//! - `--resume`: advertise `sessionCapabilities {resume, close}` (what dsh
//!   0.2.x offers), answer `session/resume` with `{}` (no id, as dsh does)
//!   and `session/close` with `{}`; `--fail-resume` makes the resume fail;
//!   `--replay-on-resume` replays a history `session/update` before the
//!   resume answers; `--resume-returns-other` answers with another id.
//! - anything else -> JSON-RPC error `-32601`
//!
//! Optional `--permission` makes the prompt first issue a reverse
//! `session/request_permission` request and await the client's response.
//!
//! Optional `--question` makes the prompt issue a reverse `elicitation/create`
//! form question after the message chunks (before the first tool call / plan),
//! await the response, and append an `answer:<action>[:<content>]` message
//! chunk so tests can assert what the runner answered the agent.

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex as AsyncMutex, oneshot};
use tokio_util::sync::CancellationToken;

type Writer = Arc<AsyncMutex<tokio::io::BufWriter<tokio::io::Stdout>>>;

struct Active {
    request_id: Value,
    cancel: CancellationToken,
}

async fn write_line(writer: &Writer, value: &Value) {
    let mut guard = writer.lock().await;
    if let Ok(text) = serde_json::to_string(value) {
        let _ = guard.write_all(text.as_bytes()).await;
        let _ = guard.write_all(b"\n").await;
        let _ = guard.flush().await;
    }
}

async fn respond(writer: &Writer, id: &Value, result: Value) {
    write_line(
        writer,
        &json!({"jsonrpc": "2.0", "id": id, "result": result}),
    )
    .await;
}

async fn respond_error(writer: &Writer, id: &Value, code: i64, message: &str) {
    write_line(
        writer,
        &json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}),
    )
    .await;
}

async fn notify(writer: &Writer, session_id: &str, update: Value) {
    write_line(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {"sessionId": session_id, "update": update}
        }),
    )
    .await;
}

fn mock_updates(extras: &[Value]) -> Vec<Value> {
    let mut updates = vec![
        json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "thinking..."}}),
        json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hello "}}),
        json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "world"}}),
        json!({"sessionUpdate": "tool_call", "toolCallId": "tool-1", "title": "read_file", "kind": "read", "status": "pending", "rawInput": {"path": "a.txt"}}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "tool-1", "status": "in_progress"}),
        json!({"sessionUpdate": "tool_call_update", "toolCallId": "tool-1", "status": "completed", "rawOutput": "content"}),
        json!({"sessionUpdate": "plan", "entries": [
            {"content": "step 1", "priority": "high", "status": "completed"},
            {"content": "step 2", "priority": "medium", "status": "pending"}
        ]}),
    ];
    updates.extend(extras.iter().cloned());
    updates
}

/// A 1×1 PNG, as an agent hands an image over ACP.
const TINY_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn scenario_updates(flag: &str) -> Vec<Value> {
    match flag {
        "--goal" => vec![
            json!({"sessionUpdate": "tool_call", "toolCallId": "goal-1", "title": "create_goal", "kind": "other", "status": "in_progress", "rawInput": {"objective": "ship it"}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "goal-1", "status": "completed", "rawOutput": {"goal": {"objective": "ship it", "phase": "active", "tokensUsed": 5, "timeUsedSeconds": 2, "threadId": "thread-1"}}}),
            json!({"sessionUpdate": "tool_call", "toolCallId": "goal-2", "title": "update_goal", "kind": "other", "status": "in_progress", "rawInput": {"status": "complete"}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "goal-2", "status": "completed", "rawOutput": {"goal": null}}),
        ],
        "--workflow" => vec![
            json!({"sessionUpdate": "tool_call", "toolCallId": "wf-1", "title": "workflow", "kind": "other", "status": "in_progress", "rawInput": {
                "meta": {"name": "demo", "description": "demo flow", "phases": [{"title": "Scan"}, {"title": "Fix"}]},
                "script": "phase('Scan')\nagent('do it', { label: 'worker', phase: 'Scan' })"
            }}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "wf-1", "status": "in_progress"}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "wf-1", "status": "completed", "rawOutput": "workflow \"demo\" completed (1 agent)\nReturn value:\n{\"ok\":true}"}),
        ],
        "--background" => vec![
            json!({"sessionUpdate": "tool_call", "toolCallId": "bg-1", "title": "bash", "kind": "execute", "status": "in_progress", "rawInput": {"command": "sleep 10", "run_in_background": true, "description": "sleep"}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "bg-1", "status": "completed", "rawOutput": "Command running in background with ID: bash_9"}),
        ],
        "--handoff" => vec![
            json!({"sessionUpdate": "tool_call", "toolCallId": "open-1", "title": "bash", "kind": "execute", "status": "in_progress", "rawInput": {"command": "tail -f log"}}),
        ],
        "--subagent" => vec![
            json!({"sessionUpdate": "tool_call", "toolCallId": "task-1", "title": "Task", "kind": "other", "status": "in_progress", "rawInput": {"description": "Explore", "prompt": "find it", "subagent_type": "Explore"}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "task-1", "status": "completed", "rawOutput": "found it"}),
        ],
        "--plan-removed" => vec![json!({"sessionUpdate": "plan", "entries": []})],
        "--proposed-plan" => vec![json!({
            "sessionUpdate": "plan",
            "markdown": "# Plan\n- step 1\n- step 2"
        })],
        "--compaction" => vec![
            json!({"sessionUpdate": "compaction_start", "compactionId": "cmp-1", "trigger": "manual"}),
            json!({"sessionUpdate": "compaction_end", "compactionId": "cmp-1", "summary": "brief", "pre_tokens": 100, "post_tokens": 20}),
        ],
        "--notice" => {
            vec![json!({"sessionUpdate": "notice", "severity": "warning", "message": "heads up"})]
        }
        // An image the agent shows in its answer: the bare ACP block.
        "--image" => vec![json!({
            "sessionUpdate": "agent_message_chunk",
            "content": {"type": "image", "mimeType": "image/png", "data": TINY_PNG}
        })],
        // The same, the way dsh wraps it, then a block that only names a URL.
        "--image-wrapped" => vec![
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "content", "content": {"type": "image", "data": TINY_PNG, "mime_type": "image/png"}}
            }),
            json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "image", "url": "https://example.invalid/x.png"}
            }),
        ],
        "--error" => vec![json!({"sessionUpdate": "error", "message": "something broke"})],
        "--rate-limit" => vec![
            json!({"sessionUpdate": "rate_limit", "info": {"status": "rejected", "resetsAt": 1234}}),
        ],
        "--polish" => vec![
            json!({"sessionUpdate": "config_option_update", "configOptions": [
                {"id": "model", "category": "model", "currentValue": "m1", "options": [{"value": "m1", "name": "M1"}]}
            ]}),
            json!({"sessionUpdate": "available_commands_update", "availableCommands": [
                {"name": "compact", "description": "Compact context"},
                {"name": "plan", "description": "Plan the work"}
            ]}),
            json!({"sessionUpdate": "session_info_update", "title": "Polished title", "updatedAt": 123}),
            json!({"sessionUpdate": "usage_update", "used": 100, "size": 1000, "cost": 0.01}),
            json!({"sessionUpdate": "compaction_start", "compactionId": "cmp-p", "trigger": "manual"}),
            json!({"sessionUpdate": "compaction_summary_chunk", "compactionId": "cmp-p", "summary": "short summary"}),
            json!({"sessionUpdate": "compaction_end", "compactionId": "cmp-p"}),
            json!({"sessionUpdate": "plan_update", "entries": [
                {"content": "step A", "status": "in_progress"}
            ]}),
            json!({"sessionUpdate": "tool_call", "toolCallId": "read-1", "title": "read_file", "kind": "other", "status": "in_progress", "rawInput": {"path": "a.txt"}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "read-1", "status": "completed", "content": [
                {"type": "content", "content": {"type": "text", "text": "file body"}}
            ]}),
            json!({"sessionUpdate": "tool_call", "toolCallId": "ask-1", "title": "ask_user_question", "kind": "other", "status": "in_progress", "rawInput": {"question": "?"}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "ask-1", "status": "completed", "rawOutput": "answer"}),
            json!({"sessionUpdate": "tool_call", "toolCallId": "bash-1", "title": "bash", "kind": "other", "status": "in_progress", "rawInput": {"command": "echo hi"}}),
            json!({"sessionUpdate": "tool_call_update", "toolCallId": "bash-1", "status": "completed", "rawOutput": "hi"}),
        ],
        _ => vec![],
    }
}

struct MockAgentOptions {
    delay_ms: u64,
    /// `--no-text`: omit the default `agent_message_chunk` text reply so the
    /// turn ends on thinking/tool output only (turn-end notice scenarios).
    no_text: bool,
    permission: bool,
    /// `--permission-path`: the file the permission request edits (`x.txt` by default).
    permission_path: Option<String>,
    /// `--permission-allow-always`: the request's allow option means "always" (`allow_always`).
    permission_allow_always: bool,
    /// `--permission-wait-ms`: how long the request waits for an answer before
    /// the prompt goes on without it (2000 by default).
    permission_wait_ms: u64,
    question: bool,
    extras: Vec<Value>,
    /// Native session id returned by `session/new` and `session/load`
    /// (default `mock-session-1`).
    session_id: String,
    /// Advertise `agentCapabilities.loadSession = true`.
    load_session: bool,
    /// Make `session/load` fail (exercises the session/new fallback).
    fail_load: bool,
    /// Advertise `sessionCapabilities {resume, close}` and answer them.
    resume: bool,
    /// Make `session/resume` fail.
    fail_resume: bool,
    /// Replay a history `session/update` before `session/resume` answers.
    replay_on_resume: bool,
    /// Answer `session/resume` with a session id of the agent's own.
    resume_returns_other: bool,
    /// State a model option and a `thought_level` option with the session, as
    /// dsh does (grouped model choices; efforts "", low, high — no `max`),
    /// and answer `session/set_config_option`.
    config_options: bool,
    /// Refuse this reasoning effort as one the model does not know.
    reject_effort: Option<String>,
    /// Append `{method, params}` JSON lines for session handshake requests.
    rpc_marker: Option<String>,
    /// Append one JSON line about how the agent was started: its arguments,
    /// the variables a launch sets, and the overlay files it was patched
    /// with.
    launch_marker: Option<String>,
    /// While a prompt runs, talk to dsh's assistant-stream bridge as its
    /// plugin does (`BERRY_DSH_STREAM_URL`).
    stream_bridge: bool,
    /// With `--stream-bridge`: in the order recorded from dsh itself — the
    /// committed chunks on the ACP wire first, the bridge's final snapshot
    /// and the attempt's end after them — where plain `--stream-bridge` has
    /// the end come first.
    stream_bridge_wire_first: bool,
    /// A turn with a tool call, as recorded from dsh: the first step's
    /// reasoning and its tool call, the second step's answer on the wire, the
    /// prompt answered — and only then the bridge's report of the first
    /// step's end and of the second step. The default updates are not sent.
    stream_bridge_tool_turn: bool,
    /// While a prompt runs, ask dsh's question bridge as its plugin does
    /// (`BERRY_DSH_QUESTIONS_URL`), then say the answer chosen.
    ask_bridge: bool,
    /// While a prompt runs, call `local/ask_user_question` over `BERRY_TOOL_SOCK`
    /// (the CLI-First ToolTransport), then finish the prompt.
    ask_tool_sock: bool,
    /// Answer the prompt with this stop reason (default `end_turn`).
    stop_reason: Option<String>,
}

/// One call to a bridge: `POST <url>` with the run's token, as the plugins
/// written for dsh do. The reply's JSON body, when the call was answered.
async fn post_bridge(url: &str, token: &str, body: &Value) -> Option<Value> {
    let (_scheme, rest) = url.split_once("://")?;
    let (authority, path) = rest.split_once('/')?;
    let mut stream = tokio::net::TcpStream::connect(authority).await.ok()?;
    let data = body.to_string();
    let head = format!(
        "POST /{path} HTTP/1.1\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        data.len()
    );
    stream.write_all(head.as_bytes()).await.ok()?;
    stream.write_all(data.as_bytes()).await.ok()?;
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), stream.read_to_end(&mut response))
        .await
        .ok()?
        .ok()?;
    let text = String::from_utf8_lossy(&response);
    let (_, body) = text.split_once("\r\n\r\n")?;
    serde_json::from_str(body).ok()
}

/// Write down how this agent was started (tests of a dsh launch): the
/// arguments, the key variables a launch hands it (their values here are test
/// tokens) and `DSH_PERMISSION_MODE`, and each `--patch` file — whether it is
/// there while the agent runs, its mode and its content.
fn record_launch(path: &str) {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    let args: Vec<String> = std::env::args().skip(1).collect();
    let env: serde_json::Map<String, Value> = std::env::vars()
        .filter(|(name, _)| name.starts_with("BERRY_DSH_KEY_") || name == "DSH_PERMISSION_MODE")
        .map(|(name, value)| (name, Value::String(value)))
        .collect();
    let patches: Vec<Value> = args
        .windows(2)
        .filter(|pair| pair[0] == "--patch")
        .map(|pair| {
            let path = pair[1].as_str();
            let metadata = std::fs::metadata(path).ok();
            json!({
                "path": path,
                "exists": metadata.is_some(),
                "mode": metadata.as_ref().map(|metadata| metadata.permissions().mode() & 0o777),
                "content": std::fs::read_to_string(path).ok(),
            })
        })
        .collect();
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        && let Ok(line) =
            serde_json::to_string(&json!({"argv": args, "env": env, "patches": patches}))
    {
        let _ = writeln!(file, "{line}");
    }
}

fn record_rpc(marker: Option<&str>, method: &str, params: &Value) {
    let Some(path) = marker else {
        return;
    };
    use std::io::Write;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        && let Ok(line) = serde_json::to_string(&json!({"method": method, "params": params}))
    {
        let _ = writeln!(file, "{line}");
    }
}

fn parse_args() -> MockAgentOptions {
    let mut args = std::env::args().skip(1);
    let mut options = MockAgentOptions {
        delay_ms: 0,
        no_text: false,
        permission: false,
        permission_path: None,
        permission_allow_always: false,
        permission_wait_ms: 2_000,
        question: false,
        extras: Vec::new(),
        session_id: "mock-session-1".to_string(),
        load_session: false,
        fail_load: false,
        resume: false,
        fail_resume: false,
        replay_on_resume: false,
        resume_returns_other: false,
        config_options: false,
        reject_effort: None,
        rpc_marker: None,
        launch_marker: None,
        stream_bridge: false,
        stream_bridge_wire_first: false,
        stream_bridge_tool_turn: false,
        ask_bridge: false,
        ask_tool_sock: false,
        stop_reason: None,
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--delay-ms" => {
                if let Some(v) = args.next() {
                    options.delay_ms = v.parse().unwrap_or(0);
                }
            }
            "--no-text" => options.no_text = true,
            "--permission" => options.permission = true,
            "--permission-path" => {
                if let Some(v) = args.next() {
                    options.permission_path = Some(v);
                }
            }
            "--permission-allow-always" => options.permission_allow_always = true,
            "--permission-wait-ms" => {
                options.permission_wait_ms =
                    args.next().and_then(|v| v.parse().ok()).unwrap_or(2_000)
            }
            "--question" => options.question = true,
            "--session-id" => {
                if let Some(v) = args.next() {
                    options.session_id = v;
                }
            }
            "--load-session" => options.load_session = true,
            "--fail-load" => options.fail_load = true,
            "--resume" => options.resume = true,
            "--fail-resume" => options.fail_resume = true,
            "--replay-on-resume" => options.replay_on_resume = true,
            "--resume-returns-other" => options.resume_returns_other = true,
            "--config-options" => options.config_options = true,
            "--reject-effort" => options.reject_effort = args.next(),
            "--rpc-marker" => options.rpc_marker = args.next(),
            "--launch-marker" => options.launch_marker = args.next(),
            "--stream-bridge" => options.stream_bridge = true,
            "--stream-bridge-wire-first" => {
                options.stream_bridge = true;
                options.stream_bridge_wire_first = true;
            }
            "--stream-bridge-tool-turn" => {
                options.stream_bridge = true;
                options.stream_bridge_tool_turn = true;
            }
            "--ask-bridge" => options.ask_bridge = true,
            "--ask-tool-sock" => options.ask_tool_sock = true,
            "--stop-reason" => options.stop_reason = args.next(),
            other => {
                if let Some(v) = other.strip_prefix("--delay-ms=") {
                    options.delay_ms = v.parse().unwrap_or(0);
                } else if let Some(v) = other.strip_prefix("--session-id=") {
                    options.session_id = v.to_string();
                } else if let Some(v) = other.strip_prefix("--rpc-marker=") {
                    options.rpc_marker = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--launch-marker=") {
                    options.launch_marker = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--stop-reason=") {
                    options.stop_reason = Some(v.to_string());
                } else if let Some(text) = other.strip_prefix("--say=") {
                    // A chunk of the answer after the scripted ones, as the
                    // agent streams it — in whatever language a test needs.
                    options.extras.push(json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": text}
                    }));
                } else {
                    let scenario = scenario_updates(other);
                    options.extras.extend(scenario);
                }
            }
        }
    }
    options
}

fn question_params(session_id: &str) -> Value {
    json!({
        "sessionId": session_id,
        "toolCallId": "tool-q",
        "mode": "form",
        "message": "Pick one",
        "requestedSchema": {
            "type": "object",
            "properties": {
                "choice": {
                    "type": "string",
                    "title": "Pick one",
                    "oneOf": [
                        {"const": "A", "title": "A"},
                        {"const": "B", "title": "B"}
                    ]
                }
            },
            "required": ["choice"]
        }
    })
}

fn question_answer_text(frame: &Value) -> String {
    if frame.get("error").is_some() {
        return "answer:error".to_string();
    }
    let result = frame.get("result").cloned().unwrap_or(Value::Null);
    let action = result
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let content = result
        .get("content")
        .filter(|v| !v.is_null())
        .map(|v| v.to_string())
        .unwrap_or_default();
    if content.is_empty() {
        format!("answer:{action}")
    } else {
        format!("answer:{action}:{content}")
    }
}

fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// What the mock's config options currently say.
struct Live {
    model: String,
    effort: String,
}

impl Default for Live {
    fn default() -> Self {
        Self {
            model: "[\"llm-pi-ai\",\"glm-5.4\"]".to_string(),
            effort: "high".to_string(),
        }
    }
}

/// The config options dsh states with a session: a model picker whose
/// choices are grouped (nested one level, opaque JSON values) and a thought
/// level without `max`.
fn config_options(live: &Live) -> Value {
    json!([
        {
            "id": "model",
            "name": "Model",
            "category": "model",
            "currentValue": live.model,
            "options": [{
                "group": "llm-pi-ai",
                "name": "llm-pi-ai",
                "options": [
                    {"value": "[\"llm-pi-ai\",\"glm-5.4\"]", "name": "glm-5.4"},
                    {"value": "[\"llm-pi-ai\",\"glm-5.3-flash\"]", "name": "glm-5.3-flash"}
                ]
            }]
        },
        {
            "id": "thought",
            "name": "Thought level",
            "category": "thought_level",
            "currentValue": live.effort,
            "options": [
                {"value": "", "name": "Provider default"},
                {"value": "low", "name": "Low"},
                {"value": "high", "name": "High"}
            ]
        }
    ])
}

#[tokio::main]
async fn main() {
    let options = parse_args();
    if let Some(path) = &options.launch_marker {
        record_launch(path);
    }
    let delay_ms = options.delay_ms;
    let no_text = options.no_text;
    let permission = options.permission;
    let permission_path = options
        .permission_path
        .clone()
        .unwrap_or_else(|| "x.txt".to_string());
    let permission_allow_always = options.permission_allow_always;
    let permission_wait_ms = options.permission_wait_ms;
    let question = options.question;
    let extras = options.extras;
    let mock_session_id = options.session_id.clone();
    let rpc_marker = options.rpc_marker.clone();
    let stream_bridge = options.stream_bridge;
    let stream_bridge_wire_first = options.stream_bridge_wire_first;
    let stream_bridge_tool_turn = options.stream_bridge_tool_turn;
    let ask_bridge = options.ask_bridge;
    let ask_tool_sock = options.ask_tool_sock;
    let stop_reason = options.stop_reason.clone();
    let writer: Writer = Arc::new(AsyncMutex::new(tokio::io::BufWriter::new(
        tokio::io::stdout(),
    )));
    let active: Arc<StdMutex<HashMap<String, Active>>> = Arc::new(StdMutex::new(HashMap::new()));
    let pending_responses: Arc<StdMutex<HashMap<String, oneshot::Sender<Value>>>> =
        Arc::new(StdMutex::new(HashMap::new()));
    let live = Arc::new(StdMutex::new(Live::default()));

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
        let method = value
            .get("method")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let id = value.get("id").cloned();
        let params = value.get("params").cloned().unwrap_or(Value::Null);

        // Response to one of our reverse requests (no method, has id).
        if method.is_empty() {
            if let Some(id) = id {
                let sender = pending_responses.lock().unwrap().remove(&id_key(&id));
                if let Some(sender) = sender {
                    let _ = sender.send(value.clone());
                }
            }
            continue;
        }

        match (method.as_str(), id) {
            ("initialize", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "initialize", &params);
                let mut agent_capabilities = json!({"loadSession": options.load_session});
                if options.resume {
                    agent_capabilities["sessionCapabilities"] =
                        json!({"resume": true, "close": true});
                }
                respond(
                    &writer,
                    &id,
                    json!({"protocolVersion": 1, "agentCapabilities": agent_capabilities}),
                )
                .await;
            }
            ("session/new", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "session/new", &params);
                let mut result = json!({"sessionId": mock_session_id});
                if options.config_options {
                    result["configOptions"] = config_options(&live.lock().unwrap());
                }
                respond(&writer, &id, result).await;
            }
            ("session/set_config_option", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "session/set_config_option", &params);
                let config_id = params
                    .get("configId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let value = params.get("value").and_then(|v| v.as_str()).unwrap_or("");
                // What becomes of it, decided and the lock let go before anything is awaited.
                let outcome = {
                    let mut live = live.lock().unwrap();
                    if config_id == "thought" && options.reject_effort.as_deref() == Some(value) {
                        None
                    } else {
                        match config_id {
                            "model" => live.model = value.to_string(),
                            "thought" => live.effort = value.to_string(),
                            _ => {}
                        }
                        let mut result = json!({});
                        if options.config_options {
                            result["configOptions"] = config_options(&live);
                        }
                        Some(result)
                    }
                };
                match outcome {
                    Some(result) => respond(&writer, &id, result).await,
                    None => {
                        respond_error(
                            &writer,
                            &id,
                            -32602,
                            &format!("Invalid params: unknown reasoning effort …: {value}"),
                        )
                        .await
                    }
                }
            }
            ("session/load", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "session/load", &params);
                if options.fail_load {
                    respond_error(&writer, &id, -32000, "session not found").await;
                } else {
                    let sid = params
                        .get("sessionId")
                        .and_then(|v| v.as_str())
                        .map(String::from)
                        .unwrap_or_else(|| mock_session_id.clone());
                    let mut result = json!({"sessionId": sid});
                    if options.config_options {
                        result["configOptions"] = config_options(&live.lock().unwrap());
                    }
                    respond(&writer, &id, result).await;
                }
            }
            ("session/resume", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "session/resume", &params);
                if options.fail_resume {
                    respond_error(&writer, &id, -32602, "session is active elsewhere").await;
                } else {
                    if options.replay_on_resume {
                        let sid = params
                            .get("sessionId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("mock-session")
                            .to_string();
                        notify(
                            &writer,
                            &sid,
                            json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "replayed: what was said before"}}),
                        )
                        .await;
                    }
                    // As dsh 0.2.x: no id in the answer.
                    let mut result = if options.resume_returns_other {
                        json!({"sessionId": "another-native-session"})
                    } else {
                        json!({})
                    };
                    if options.config_options {
                        result["configOptions"] = config_options(&live.lock().unwrap());
                    }
                    respond(&writer, &id, result).await;
                }
            }
            ("session/close", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "session/close", &params);
                respond(&writer, &id, json!({})).await;
            }
            ("session/set_model", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "session/set_model", &params);
                respond(&writer, &id, json!({})).await;
            }
            ("session/prompt", Some(id)) => {
                record_rpc(rpc_marker.as_deref(), "session/prompt", &params);
                let session_id = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("mock-session")
                    .to_string();
                let cancel = CancellationToken::new();
                let scenario_updates = extras.clone();
                {
                    let mut guard = active.lock().unwrap();
                    guard.insert(
                        session_id.clone(),
                        Active {
                            request_id: id.clone(),
                            cancel: cancel.clone(),
                        },
                    );
                }
                let writer = writer.clone();
                let active = active.clone();
                let pending_responses = pending_responses.clone();
                let prompt_id = id.clone();
                let stop_reason = stop_reason.clone();
                let permission_path = permission_path.clone();
                tokio::spawn(async move {
                    // dsh's sidecar bridges, used as the plugins written for
                    // it use them.
                    if stream_bridge_tool_turn
                        && let (Ok(url), Ok(token)) = (
                            std::env::var("BERRY_DSH_STREAM_URL"),
                            std::env::var("BERRY_DSH_STREAM_TOKEN"),
                        )
                    {
                        post_bridge(
                            &url,
                            &token,
                            &json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a1", "reasoning": "Think"}),
                        )
                        .await;
                        notify(
                            &writer,
                            &session_id,
                            json!({
                                "sessionUpdate": "agent_thought_chunk",
                                "content": {"type": "text", "text": "Think."}
                            }),
                        )
                        .await;
                        for update in [
                            json!({"sessionUpdate": "tool_call", "toolCallId": "call-1", "title": "bash", "kind": "execute", "status": "pending", "rawInput": {"command": "echo TOOL-OK-1"}}),
                            json!({"sessionUpdate": "tool_call_update", "toolCallId": "call-1", "status": "in_progress"}),
                            json!({"sessionUpdate": "tool_call_update", "toolCallId": "call-1", "status": "completed", "rawOutput": "TOOL-OK-1"}),
                            json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "TOOL-OK-1"}}),
                        ] {
                            notify(&writer, &session_id, update).await;
                        }
                        respond(
                            &writer,
                            &prompt_id,
                            json!({"stopReason": stop_reason.unwrap_or_else(|| "end_turn".to_string())}),
                        )
                        .await;
                        {
                            let mut guard = active.lock().unwrap();
                            if guard
                                .get(&session_id)
                                .map(|a| a.request_id == prompt_id)
                                .unwrap_or(false)
                            {
                                guard.remove(&session_id);
                            }
                        }
                        // The bridge, a moment (or a turn) behind the wire.
                        for frame in [
                            json!({"type": "end", "sessionId": session_id, "attemptId": "a1", "outcome": "abandoned"}),
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a2", "text": "TOOL-OK-1"}),
                            json!({"type": "end", "sessionId": session_id, "attemptId": "a2", "outcome": "committed"}),
                        ] {
                            post_bridge(&url, &token, &frame).await;
                        }
                        return;
                    } else if stream_bridge_wire_first
                        && let (Ok(url), Ok(token)) = (
                            std::env::var("BERRY_DSH_STREAM_URL"),
                            std::env::var("BERRY_DSH_STREAM_TOKEN"),
                        )
                    {
                        // Recorded from dsh 0.3.0-rc.5: an attempt the model
                        // retried, then one that answers — its live snapshots,
                        // its committed chunks on the wire, and only then the
                        // bridge's final snapshot and its end.
                        for frame in [
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a1", "reasoning": "Think"}),
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a1", "reasoning": "Thinking...", "text": "Hel"}),
                            json!({"type": "end", "sessionId": session_id, "attemptId": "a1", "outcome": "abandoned"}),
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a2", "text": "Hello "}),
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a2", "reasoning": "Plan ", "text": "Hello wor"}),
                        ] {
                            post_bridge(&url, &token, &frame).await;
                        }
                        notify(
                            &writer,
                            &session_id,
                            json!({
                                "sessionUpdate": "agent_thought_chunk",
                                "content": {"type": "text", "text": "Plan done."}
                            }),
                        )
                        .await;
                        notify(
                            &writer,
                            &session_id,
                            json!({
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": "Hello world"}
                            }),
                        )
                        .await;
                        for frame in [
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a2", "reasoning": "Plan done.", "text": "Hello world"}),
                            json!({"type": "end", "sessionId": session_id, "attemptId": "a2", "outcome": "committed"}),
                        ] {
                            post_bridge(&url, &token, &frame).await;
                        }
                    } else if stream_bridge
                        && let (Ok(url), Ok(token)) = (
                            std::env::var("BERRY_DSH_STREAM_URL"),
                            std::env::var("BERRY_DSH_STREAM_TOKEN"),
                        )
                    {
                        for frame in [
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a1", "reasoning": "Think"}),
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a1", "reasoning": "Thinking...", "text": "Hel"}),
                            json!({"type": "notice", "sessionId": session_id, "notice": {"kind": "model-retry", "retry": 2, "maxRetries": 3, "delayMs": 5000, "code": "ECONNRESET", "message": " socket hang up "}}),
                            // The same thing again at once is not news.
                            json!({"type": "notice", "sessionId": session_id, "notice": {"kind": "model-retry", "retry": 3, "maxRetries": 3, "delayMs": 5000}}),
                            json!({"type": "end", "sessionId": session_id, "attemptId": "a1", "outcome": "abandoned"}),
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a2", "text": "Hello "}),
                            json!({"type": "end", "sessionId": session_id, "attemptId": "a2", "outcome": "committed"}),
                            // A fast next attempt's snapshot, before the
                            // committed chunks of the last one are consumed.
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a3", "text": "Nex"}),
                        ] {
                            post_bridge(&url, &token, &frame).await;
                        }
                        // What dsh commits, on the ACP wire after the end.
                        notify(
                            &writer,
                            &session_id,
                            json!({
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": "Hello world"}
                            }),
                        )
                        .await;
                        for frame in [
                            json!({"type": "snapshot", "sessionId": session_id, "attemptId": "a3", "text": "Nex"}),
                            json!({"type": "end", "sessionId": session_id, "attemptId": "a3", "outcome": "committed"}),
                        ] {
                            post_bridge(&url, &token, &frame).await;
                        }
                        notify(
                            &writer,
                            &session_id,
                            json!({
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": "Next"}
                            }),
                        )
                        .await;
                    }
                    if ask_bridge
                        && let (Ok(url), Ok(token)) = (
                            std::env::var("BERRY_DSH_QUESTIONS_URL"),
                            std::env::var("BERRY_DSH_QUESTIONS_TOKEN"),
                        )
                    {
                        let reply = post_bridge(&url, &token, &json!({
                            "sessionId": session_id,
                            "questions": [{"id": "q1", "question": "Which?", "options": [{"label": "Red"}, {"label": "Blue"}]}],
                            "toolCallId": "call-1"
                        }))
                        .await;
                        let chosen = reply
                            .as_ref()
                            .map(|reply| {
                                reply["status"]
                                    .as_str()
                                    .filter(|status| *status == "answered")
                                    .and_then(|_| reply["answers"][0]["selected"][0].as_str())
                                    .unwrap_or("nothing-chosen")
                                    .to_string()
                            })
                            .unwrap_or_else(|| "no-reply".to_string());
                        notify(
                            &writer,
                            &session_id,
                            json!({
                                "sessionUpdate": "agent_message_chunk",
                                "content": {"type": "text", "text": chosen}
                            }),
                        )
                        .await;
                    }
                    if ask_tool_sock && let Ok(sock) = std::env::var("BERRY_TOOL_SOCK") {
                        #[cfg(unix)]
                        {
                            if let Ok(mut stream) = tokio::net::UnixStream::connect(&sock).await {
                                let request = json!({
                                    "method": "call",
                                    "tool": "local/ask_user_question",
                                    "args": {"prompt": format!("ask over {sock}")}
                                });
                                let _ = stream.write_all(format!("{request}\n").as_bytes()).await;
                                let mut line = String::new();
                                let mut reader = tokio::io::BufReader::new(stream);
                                let _ = tokio::time::timeout(
                                    Duration::from_secs(20),
                                    reader.read_line(&mut line),
                                )
                                .await;
                            }
                        }
                    }
                    if permission {
                        let req_id = Value::String("perm-req-1".to_string());
                        let (tx, rx) = oneshot::channel::<Value>();
                        pending_responses
                            .lock()
                            .unwrap()
                            .insert(id_key(&req_id), tx);
                        write_line(
                            &writer,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "method": "session/request_permission",
                                "params": {
                                    "sessionId": session_id,
                                    "toolCall": {
                                        "toolCallId": "tool-1",
                                        "title": "write_file",
                                        "kind": "edit",
                                        "rawInput": {"path": permission_path}
                                    },
                                    "options": [
                                        {"optionId": "reject", "name": "Reject", "kind": "reject_once"},
                                        {"optionId": "allow", "name": "Allow", "kind": if permission_allow_always { "allow_always" } else { "allow_once" }}
                                    ]
                                }
                            }),
                        )
                        .await;
                        let _ = tokio::time::timeout(Duration::from_millis(permission_wait_ms), rx)
                            .await;
                    }
                    let delay = Duration::from_millis(delay_ms);
                    let mut cancelled = false;
                    let mut question_asked = false;
                    let mut updates = mock_updates(&scenario_updates);
                    if no_text {
                        updates.retain(|update| {
                            update.get("sessionUpdate").and_then(Value::as_str)
                                != Some("agent_message_chunk")
                        });
                    }
                    for update in updates {
                        // Ask after the message chunks and before the first
                        // tool_call (and therefore before the plan update), so
                        // the follow-up answer chunk still lands in the same
                        // message stream.
                        if question
                            && !question_asked
                            && update.get("sessionUpdate").and_then(|v| v.as_str())
                                == Some("tool_call")
                        {
                            question_asked = true;
                            let req_id = Value::String("q-req-1".to_string());
                            let (tx, rx) = oneshot::channel::<Value>();
                            pending_responses
                                .lock()
                                .unwrap()
                                .insert(id_key(&req_id), tx);
                            write_line(
                                &writer,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": req_id,
                                    "method": "elicitation/create",
                                    "params": question_params(&session_id)
                                }),
                            )
                            .await;
                            let answer = tokio::select! {
                                _ = cancel.cancelled() => None,
                                res = tokio::time::timeout(Duration::from_secs(5), rx) => {
                                    Some(match res {
                                        Ok(Ok(frame)) => question_answer_text(&frame),
                                        Ok(Err(_)) => "answer:error".to_string(),
                                        Err(_) => "answer:timeout".to_string(),
                                    })
                                }
                            };
                            let Some(text) = answer else {
                                cancelled = true;
                                break;
                            };
                            notify(
                                &writer,
                                &session_id,
                                json!({
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": {"type": "text", "text": format!(" {text}")}
                                }),
                            )
                            .await;
                            if cancel.is_cancelled() {
                                cancelled = true;
                                break;
                            }
                        }
                        if !delay.is_zero() {
                            tokio::select! {
                                _ = cancel.cancelled() => {
                                    cancelled = true;
                                    break;
                                }
                                _ = tokio::time::sleep(delay) => {}
                            }
                        } else if cancel.is_cancelled() {
                            cancelled = true;
                            break;
                        }
                        if cancel.is_cancelled() {
                            cancelled = true;
                            break;
                        }
                        notify(&writer, &session_id, update).await;
                    }
                    let stop_reason = if cancelled || cancel.is_cancelled() {
                        "cancelled".to_string()
                    } else {
                        stop_reason.unwrap_or_else(|| "end_turn".to_string())
                    };
                    respond(&writer, &prompt_id, json!({"stopReason": stop_reason})).await;
                    {
                        let mut guard = active.lock().unwrap();
                        let remove = guard
                            .get(&session_id)
                            .map(|a| a.request_id == prompt_id)
                            .unwrap_or(false);
                        if remove {
                            guard.remove(&session_id);
                        }
                    }
                });
            }
            ("session/cancel", None) => {
                let session_id = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let token = active
                    .lock()
                    .unwrap()
                    .get(&session_id)
                    .map(|a| a.cancel.clone());
                if let Some(token) = token {
                    token.cancel();
                }
            }
            // Runner-submitted mode change (`hub.command.session_config` →
            // `session/set_mode` on the next turn). Accepted for any mode id
            // and echoed as an ACP `current_mode_update` so tests can observe
            // the applied mode.
            ("session/set_mode", Some(id)) => {
                let session_id = params
                    .get("sessionId")
                    .and_then(|v| v.as_str())
                    .unwrap_or("mock-session-1")
                    .to_string();
                let mode_id = params
                    .get("modeId")
                    .or_else(|| params.get("mode_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                eprintln!("set_mode: session={session_id} mode={mode_id}");
                record_rpc(rpc_marker.as_deref(), "session/set_mode", &params);
                respond(&writer, &id, json!({})).await;
                notify(
                    &writer,
                    &session_id,
                    json!({"sessionUpdate": "current_mode_update", "currentModeId": mode_id}),
                )
                .await;
            }
            (_, Some(id)) => {
                respond_error(&writer, &id, -32601, "method not found").await;
            }
            _ => {}
        }
    }
}
