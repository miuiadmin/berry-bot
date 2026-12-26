//! Minimal Codex app-server mock used by berry-runner tests.
//!
//! Reads jsonrpc-lite frames (one JSON object per line, with or without
//! `"jsonrpc":"2.0"`) from stdin and writes responses / notifications to
//! stdout. Supports:
//! - `initialize` -> `{"userAgent":"berry-test-mock-codex"}`
//! - `thread/start` -> `{"thread":{"id":"mock-thread-1"},"model":"mock-model"}`
//! - `turn/start` -> emits a fixed notification sequence (optionally slowed by
//!   `--delay-ms <ms>`) and then responds `{"turn":{"id":...,"status":"completed"}}`:
//!   `turn/started`, two `item/agentMessage/delta`s ("Hello " / "codex"),
//!   `item/completed` agentMessage ("Hello codex"), `item/started`
//!   commandExecution, `item/commandExecution/outputDelta`,
//!   `item/completed` commandExecution (exitCode 0), `thread/tokenUsage/updated`,
//!   `turn/completed`.
//! - `turn/interrupt` (request or notification) -> cancels the active turn
//!   (finishes it with `turn/completed` status `interrupted`) and answers
//!   `{"ok":true}`; when `--interrupt-marker <path>` is given, creates the
//!   marker file so tests can prove the interrupt RPC was received.
//! - `--goal-rpc`: accepts `thread/goal/set {threadId, objective?, status?,
//!   tokenBudget?}` -> responds `{"goal":{...}}` and emits
//!   `thread/goal/updated` (without the flag it answers `-32601`).
//! - `--rpc-marker <path>`: appends `{method, params}` JSON lines for
//!   `thread/start`, `turn/start` and `thread/goal/set` so tests can observe
//!   the exact params the runner sent.
//! - `--goal` / `--background` / `--subagent` / `--compaction` / `--retry`:
//!   extra notification scenarios emitted during a turn.
//! - `--question`: after the first completed agent message (and before the
//!   command execution notifications), send a server->client
//!   `item/tool/requestUserInput` request (id `q-req-1`) and wait for the
//!   client response. The received frame is logged to stderr and summarized
//!   into a second agent message item (`msg-q-1`, e.g.
//!   `answer:{"choice":{"answers":["A"]}}` / `answer:{}` / `answer:error:...`);
//!   on turn cancel or a 5s timeout the turn continues/completes accordingly.
//! - anything else with an id -> JSON-RPC error `-32601`.
//!
//! Unknown positional args (e.g. `app-server`) are ignored.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{Mutex as AsyncMutex, oneshot};
use tokio_util::sync::CancellationToken;

type Writer = Arc<AsyncMutex<tokio::io::BufWriter<tokio::io::Stdout>>>;
type PendingResponses = Arc<StdMutex<HashMap<String, oneshot::Sender<Value>>>>;

struct Active {
    turn_id: String,
    cancel: CancellationToken,
}

#[derive(Clone)]
struct Options {
    delay_ms: u64,
    interrupt_marker: Option<String>,
    question: bool,
    goal: bool,
    background: bool,
    subagent: bool,
    compaction: bool,
    retry: bool,
    /// When set, accepts `thread/goal/set` (responds with a goal + emits
    /// `thread/goal/updated`); without it unknown methods still get `-32601`.
    goal_rpc: bool,
    /// When set, appends `{method, params}` JSON lines for `thread/start`,
    /// `turn/start` and `thread/goal/set` to this file for test assertions.
    rpc_marker: Option<String>,
    /// Reject `thread/resume` with an error (exercises the thread/start fallback).
    reject_resume: bool,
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
    write_line(writer, &json!({"id": id, "result": result})).await;
}

async fn respond_error(writer: &Writer, id: &Value, code: i64, message: &str) {
    write_line(
        writer,
        &json!({"id": id, "error": {"code": code, "message": message}}),
    )
    .await;
}

async fn notify(writer: &Writer, method: &str, params: Value) {
    write_line(writer, &json!({"method": method, "params": params})).await;
}

async fn request(writer: &Writer, id: &Value, method: &str, params: Value) {
    write_line(
        writer,
        &json!({"id": id, "method": method, "params": params}),
    )
    .await;
}

fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn question_params(thread_id: &str, turn_id: &str) -> Value {
    json!({
        "threadId": thread_id,
        "turnId": turn_id,
        "itemId": "tool-q",
        "isBlocking": true,
        "questions": [{
            "id": "choice",
            "header": "Choose",
            "question": "Pick one",
            "isOther": false,
            "isSecret": false,
            "options": [
                {"label": "A", "description": "A"},
                {"label": "B", "description": "B"}
            ]
        }]
    })
}

fn question_answer_text(frame: &Value) -> String {
    if let Some(err) = frame.get("error").filter(|e| !e.is_null()) {
        let message = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("error");
        return format!("answer:error:{message}");
    }
    let result = frame.get("result").cloned().unwrap_or(Value::Null);
    if let Some(answers) = result.get("answers") {
        let compact = serde_json::to_string(answers).unwrap_or_else(|_| "null".to_string());
        return format!("answer:{compact}");
    }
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

fn parse_args() -> Options {
    let mut options = Options {
        delay_ms: 0,
        interrupt_marker: None,
        question: false,
        goal: false,
        background: false,
        subagent: false,
        compaction: false,
        retry: false,
        goal_rpc: false,
        rpc_marker: None,
        reject_resume: false,
    };
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--delay-ms" => {
                if let Some(v) = args.next() {
                    options.delay_ms = v.parse().unwrap_or(0);
                }
            }
            "--interrupt-marker" => {
                options.interrupt_marker = args.next();
            }
            "--question" => {
                options.question = true;
            }
            "--goal" => options.goal = true,
            "--background" => options.background = true,
            "--subagent" => options.subagent = true,
            "--compaction" => options.compaction = true,
            "--retry" => options.retry = true,
            "--goal-rpc" => options.goal_rpc = true,
            "--rpc-marker" => {
                options.rpc_marker = args.next();
            }
            "--reject-resume" => {
                options.reject_resume = true;
            }
            other => {
                if let Some(v) = other.strip_prefix("--delay-ms=") {
                    options.delay_ms = v.parse().unwrap_or(0);
                } else if let Some(v) = other.strip_prefix("--interrupt-marker=") {
                    options.interrupt_marker = Some(v.to_string());
                } else if let Some(v) = other.strip_prefix("--rpc-marker=") {
                    options.rpc_marker = Some(v.to_string());
                }
            }
        }
    }
    options
}

fn record_rpc(marker: Option<&str>, method: &str, params: &Value) {
    let Some(path) = marker else {
        return;
    };
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        && let Ok(line) = serde_json::to_string(&json!({"method": method, "params": params}))
    {
        use std::io::Write;
        let _ = writeln!(file, "{line}");
    }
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

fn flag_notifications(options: &Options, thread_id: &str, turn_id: &str) -> Vec<(String, Value)> {
    let mut out = Vec::new();
    if options.goal {
        out.push((
            "thread/goal/updated".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "goal": {
                    "threadId": thread_id,
                    "objective": "ship goal",
                    "status": "active",
                    "tokenBudget": 1000,
                    "tokensUsed": 5,
                    "timeUsedSeconds": 1
                }
            }),
        ));
        out.push((
            "thread/goal/updated".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "goal": {
                    "threadId": thread_id,
                    "objective": "ship goal",
                    "status": "complete",
                    "tokenBudget": 1000,
                    "tokensUsed": 10,
                    "timeUsedSeconds": 2
                }
            }),
        ));
    }
    if options.background {
        out.push((
            "item/started".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {
                    "id": "bg-cmd-1",
                    "type": "commandExecution",
                    "command": "sleep 99",
                    "status": "inProgress"
                }
            }),
        ));
    }
    if options.subagent {
        out.push((
            "item/started".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {
                    "id": "collab-1",
                    "type": "collabAgentToolCall",
                    "tool": "spawn_agent",
                    "receiverThreadIds": ["agent-1"],
                    "prompt": "investigate",
                    "agentType": "explorer",
                    "model": "gpt-5"
                }
            }),
        ));
        out.push((
            "item/completed".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {
                    "id": "collab-2",
                    "type": "collabAgentToolCall",
                    "tool": "wait_agent",
                    "agentsStates": {
                        "agent-1": {"status": "completed", "message": "found it"}
                    }
                }
            }),
        ));
    }
    if options.compaction {
        out.push((
            "item/started".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {"id": "compact-1", "type": "contextCompaction"}
            }),
        ));
        out.push((
            "item/completed".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "item": {
                    "id": "compact-1",
                    "type": "contextCompaction",
                    "summary": "kept decisions",
                    "pre_tokens": 500,
                    "post_tokens": 80
                }
            }),
        ));
    }
    if options.retry {
        out.push((
            "error".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "error": {"message": "temporary hiccup"},
                "willRetry": true
            }),
        ));
    }
    out
}

fn turn_notifications(thread_id: &str, turn_id: &str) -> Vec<(String, Value)> {
    let scope = json!({"threadId": thread_id, "turnId": turn_id});
    let with_scope = |extra: Value| -> Value {
        let mut merged = scope.as_object().cloned().unwrap_or_default();
        if let Some(extra) = extra.as_object() {
            for (k, v) in extra {
                merged.insert(k.clone(), v.clone());
            }
        }
        Value::Object(merged)
    };
    vec![
        (
            "item/agentMessage/delta".to_string(),
            with_scope(json!({"itemId": "msg-1", "delta": "Hello "})),
        ),
        (
            "item/agentMessage/delta".to_string(),
            with_scope(json!({"itemId": "msg-1", "delta": "codex"})),
        ),
        (
            "item/completed".to_string(),
            with_scope(json!({
                "item": {"id": "msg-1", "type": "agentMessage", "text": "Hello codex"}
            })),
        ),
        (
            "item/started".to_string(),
            with_scope(json!({
                "item": {
                    "id": "cmd-1",
                    "type": "commandExecution",
                    "command": "echo Hello codex",
                    "cwd": "/tmp"
                }
            })),
        ),
        (
            "item/commandExecution/outputDelta".to_string(),
            with_scope(json!({"itemId": "cmd-1", "delta": "Hello codex\n"})),
        ),
        (
            "item/completed".to_string(),
            with_scope(json!({
                "item": {
                    "id": "cmd-1",
                    "type": "commandExecution",
                    "command": "echo Hello codex",
                    "cwd": "/tmp",
                    "aggregatedOutput": "Hello codex\n",
                    "exitCode": 0,
                    "status": "completed"
                }
            })),
        ),
        (
            "thread/tokenUsage/updated".to_string(),
            json!({
                "threadId": thread_id,
                "turnId": turn_id,
                "tokenUsage": {
                    "total": {
                        "inputTokens": 12,
                        "cachedInputTokens": 4,
                        "outputTokens": 6,
                        "reasoningOutputTokens": 2,
                        "totalTokens": 18
                    },
                    "last": {
                        "inputTokens": 12,
                        "cachedInputTokens": 4,
                        "outputTokens": 6,
                        "reasoningOutputTokens": 2,
                        "totalTokens": 18
                    },
                    "modelContextWindow": 272000
                }
            }),
        ),
    ]
}

#[tokio::main]
async fn main() {
    let options = parse_args();
    let writer: Writer = Arc::new(AsyncMutex::new(tokio::io::BufWriter::new(
        tokio::io::stdout(),
    )));
    let active: Arc<StdMutex<Option<Active>>> = Arc::new(StdMutex::new(None));
    let next_turn = Arc::new(AtomicU64::new(0));
    let interrupt_marker = Arc::new(options.interrupt_marker.clone());
    let pending_responses: PendingResponses = Arc::new(StdMutex::new(HashMap::new()));
    let ask_question = options.question;
    let delay_ms = options.delay_ms;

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
        // Responses to our reverse requests (no method, has id).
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
                respond(&writer, &id, json!({"userAgent": "berry-test-mock-codex"})).await;
            }
            ("initialized", None) => {}
            ("thread/start", Some(id)) => {
                record_rpc(options.rpc_marker.as_deref(), "thread/start", &params);
                respond(
                    &writer,
                    &id,
                    json!({"thread": {"id": "mock-thread-1"}, "model": "mock-model"}),
                )
                .await;
            }
            ("thread/resume", Some(id)) => {
                record_rpc(options.rpc_marker.as_deref(), "thread/resume", &params);
                if options.reject_resume {
                    respond_error(&writer, &id, -32000, "thread not found").await;
                } else {
                    let thread_id = params
                        .get("threadId")
                        .or_else(|| params.get("thread_id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("mock-thread-1");
                    respond(
                        &writer,
                        &id,
                        json!({"thread": {"id": thread_id}, "model": "mock-model"}),
                    )
                    .await;
                }
            }
            ("thread/goal/set", Some(id)) if options.goal_rpc => {
                record_rpc(options.rpc_marker.as_deref(), "thread/goal/set", &params);
                let thread_id = params
                    .get("threadId")
                    .or_else(|| params.get("thread_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("mock-thread-1");
                let objective = params
                    .get("objective")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let status = params
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("active")
                    .to_string();
                let token_budget = params.get("tokenBudget").cloned().unwrap_or(Value::Null);
                let goal = json!({
                    "threadId": thread_id,
                    "objective": objective,
                    "status": status,
                    "tokenBudget": token_budget,
                    "tokensUsed": 0,
                    "timeUsedSeconds": 0,
                    "createdAt": 1,
                    "updatedAt": 2,
                });
                respond(&writer, &id, json!({"goal": goal})).await;
                notify(
                    &writer,
                    "thread/goal/updated",
                    json!({"threadId": thread_id, "goal": goal}),
                )
                .await;
            }
            ("turn/start", Some(id)) => {
                record_rpc(options.rpc_marker.as_deref(), "turn/start", &params);
                let thread_id = params
                    .get("threadId")
                    .or_else(|| params.get("thread_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("mock-thread-1")
                    .to_string();
                let n = next_turn.fetch_add(1, Ordering::SeqCst) + 1;
                let turn_id = format!("mock-turn-{n}");
                let cancel = CancellationToken::new();
                {
                    let mut guard = active.lock().unwrap();
                    *guard = Some(Active {
                        turn_id: turn_id.clone(),
                        cancel: cancel.clone(),
                    });
                }
                let writer_task = writer.clone();
                let active_task = active.clone();
                let pending_task = pending_responses.clone();
                let delay = Duration::from_millis(delay_ms);
                let extra_notifications = flag_notifications(&options, &thread_id, &turn_id);
                let request_id = id.clone();
                tokio::spawn(async move {
                    // `turn/started` is immediate (like the real app-server); the
                    // remaining notifications are paced by `--delay-ms`.
                    notify(
                        &writer_task,
                        "turn/started",
                        json!({
                            "threadId": thread_id,
                            "turn": {"id": turn_id, "status": "inProgress"}
                        }),
                    )
                    .await;
                    let mut cancelled = false;
                    let mut question_asked = false;
                    let mut all_notifications = turn_notifications(&thread_id, &turn_id);
                    all_notifications.extend(extra_notifications);
                    for (method, params) in all_notifications {
                        if !wait_or_cancel(delay, &cancel).await {
                            cancelled = true;
                            break;
                        }
                        notify(&writer_task, &method, params).await;
                        if ask_question && !question_asked && method == "item/completed" {
                            question_asked = true;
                            let req_id = Value::String("q-req-1".to_string());
                            let (tx, rx) = oneshot::channel::<Value>();
                            pending_task.lock().unwrap().insert(id_key(&req_id), tx);
                            request(
                                &writer_task,
                                &req_id,
                                "item/tool/requestUserInput",
                                question_params(&thread_id, &turn_id),
                            )
                            .await;
                            let answer = tokio::select! {
                                _ = cancel.cancelled() => None,
                                res = tokio::time::timeout(Duration::from_secs(5), rx) => {
                                    Some(match res {
                                        Ok(Ok(frame)) => {
                                            eprintln!(
                                                "question_response: {}",
                                                serde_json::to_string(&frame)
                                                    .unwrap_or_default()
                                            );
                                            question_answer_text(&frame)
                                        }
                                        Ok(Err(_)) => "answer:error".to_string(),
                                        Err(_) => "answer:timeout".to_string(),
                                    })
                                }
                            };
                            let Some(text) = answer else {
                                cancelled = true;
                                break;
                            };
                            if cancel.is_cancelled() {
                                cancelled = true;
                                break;
                            }
                            notify(
                                &writer_task,
                                "item/agentMessage/delta",
                                json!({
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "itemId": "msg-q-1",
                                    "delta": text
                                }),
                            )
                            .await;
                            notify(
                                &writer_task,
                                "item/completed",
                                json!({
                                    "threadId": thread_id,
                                    "turnId": turn_id,
                                    "item": {
                                        "id": "msg-q-1",
                                        "type": "agentMessage",
                                        "text": text
                                    }
                                }),
                            )
                            .await;
                        }
                    }
                    let status = if cancelled || cancel.is_cancelled() {
                        "interrupted"
                    } else {
                        "completed"
                    };
                    notify(
                        &writer_task,
                        "turn/completed",
                        json!({
                            "threadId": thread_id,
                            "turn": {"id": turn_id, "status": status}
                        }),
                    )
                    .await;
                    respond(
                        &writer_task,
                        &request_id,
                        json!({"turn": {"id": turn_id, "status": status}}),
                    )
                    .await;
                    {
                        let mut guard = active_task.lock().unwrap();
                        let same = guard
                            .as_ref()
                            .map(|a| a.turn_id == turn_id)
                            .unwrap_or(false);
                        if same {
                            *guard = None;
                        }
                    }
                });
            }
            ("turn/interrupt", id_opt) => {
                let token = {
                    let guard = active.lock().unwrap();
                    guard.as_ref().map(|a| a.cancel.clone())
                };
                if let Some(marker) = interrupt_marker.as_ref() {
                    let _ = std::fs::write(marker, "interrupted\n");
                }
                if let Some(id) = id_opt {
                    respond(&writer, &id, json!({"ok": true})).await;
                }
                if let Some(token) = token {
                    token.cancel();
                }
            }
            (_, Some(id)) => {
                respond_error(&writer, &id, -32601, "method not found").await;
            }
            _ => {}
        }
    }
}
