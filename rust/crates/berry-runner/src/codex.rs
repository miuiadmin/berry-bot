//! Codex app-server adapter: JSONL JSON-RPC (jsonrpc-lite) over stdin/stdout.
//!
//! The wire protocol matches the legacy Berry Codex launcher/event converter
//! (`cli/src/codex/codexAppServerClient.ts` + `utils/appServerEventConverter.ts`):
//!
//! 1. spawn `<bin> app-server [extra args...]` (one child process per turn, like
//!    the ACP adapter);
//! 2. request `initialize {clientInfo, capabilities}` then notify `initialized`;
//! 3. request `thread/start {cwd, approvalPolicy}` → `thread.id`;
//! 4. request `turn/start {threadId, cwd, input:[{type:"text", text}]}` and
//!    stream notifications until `turn/completed` (or a non-retryable `error`);
//! 5. cancel sends `turn/interrupt {threadId, turnId}` and kills the child.
//!
//! Server→client question/elicitation requests (`item/tool/requestUserInput`
//! and `mcpServer/elicitation/request`) emit `question.requested`, register a
//! waiter with the shared [`QuestionBroker`] and await a
//! `hub.command.respond_question` answer, the turn cancel token, or a timeout.
//! Any other reverse request (approvals, ...) gets JSON-RPC error `-32601`.
//!
//! Frames are sent without a `jsonrpc` member (the legacy client does the same;
//! Codex's app-server protocol is JSON-RPC shaped but does not require it).
//! Incoming frames with or without `jsonrpc` are accepted.
//!
//! Parsing lives in the pure function [`parse_codex_notification`] so fixture
//! tests can exercise concrete notification shapes without a Codex binary.

use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use berry_protocol::{
    BerryEventPayload, Channel, ErrorRecord, FileChange, PlanEntry, PlanRecord, QuestionRecord,
    StreamRef, ToolCallRecord, ToolKind, ToolStatus, UsageRecord,
};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::acp::{DEFAULT_QUESTION_TIMEOUT, QUESTION_TIMEOUT_ENV};
use crate::adapter::{AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext};
use crate::question::{QuestionBroker, QuestionDecision};
use crate::util::lock_or_recover;

/// Default timeout for the `initialize` / `thread/start` handshake requests.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

fn question_timeout_from_env() -> Duration {
    std::env::var(QUESTION_TIMEOUT_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_QUESTION_TIMEOUT)
}

pub struct CodexAdapter {
    /// Full argv: `[executable, "app-server", extra args...]`.
    command: Vec<String>,
    request_timeout: Duration,
    question_timeout: Duration,
}

impl CodexAdapter {
    pub fn new(command: Vec<String>) -> Self {
        Self {
            command,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            question_timeout: question_timeout_from_env(),
        }
    }

    /// Default command: `BERRY_CODEX_APP_SERVER_BIN` (default `codex`) +
    /// `app-server` (same argv the legacy launcher spawns).
    pub fn default_command() -> Vec<String> {
        let bin = std::env::var("BERRY_CODEX_APP_SERVER_BIN")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "codex".to_string());
        vec![bin, "app-server".to_string()]
    }

    /// Parse a codex agent spec:
    /// - `codex` — `$BERRY_CODEX_APP_SERVER_BIN` (default `codex`) `app-server`
    /// - `codex:<cmd> [args...]` — `<cmd>` `app-server` `[args...]`
    ///   (an explicit `app-server` right after `<cmd>` is not duplicated)
    /// - `codex [args...]` — default binary with extra args
    pub fn from_spec(spec: &str) -> Result<Self, String> {
        let spec = spec.trim();
        if spec == "codex" {
            return Ok(Self::new(Self::default_command()));
        }
        if let Some(rest) = spec.strip_prefix("codex:") {
            let parts: Vec<String> = rest.split_whitespace().map(String::from).collect();
            if parts.is_empty() {
                return Err("codex spec is missing a command after prefix".into());
            }
            let mut command = vec![parts[0].clone()];
            if !(parts.len() >= 2 && parts[1] == "app-server") {
                command.push("app-server".to_string());
            }
            command.extend(parts[1..].iter().cloned());
            return Ok(Self::new(command));
        }
        if let Some(rest) = spec.strip_prefix("codex ") {
            let mut command = Self::default_command();
            command.extend(rest.split_whitespace().map(String::from));
            return Ok(Self::new(command));
        }
        Err(format!("unknown codex spec: {spec}"))
    }

    pub fn command(&self) -> &[String] {
        &self.command
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Override the question/elicitation wait timeout (defaults to 300s or
    /// `BERRY_RUNNER_QUESTION_TIMEOUT_MS`).
    pub fn with_question_timeout(mut self, timeout: Duration) -> Self {
        self.question_timeout = timeout;
        self
    }
}

#[derive(Debug, Clone, Default)]
pub struct StreamState {
    pub stream_id: String,
    pub text: String,
    pub settled: bool,
    pub last_delta: Option<String>,
}

/// Mutable per-turn parse state for Codex app-server notifications.
#[derive(Debug, Default)]
pub struct CodexTurnState {
    /// Runner turn id (used to derive stream ids).
    pub turn_id: String,
    pub thread_id: Option<String>,
    pub native_turn_id: Option<String>,
    pub model: Option<String>,
    pub message_streams: HashMap<String, StreamState>,
    pub message_order: Vec<String>,
    pub completed_messages: HashSet<String>,
    pub reasoning_streams: HashMap<String, StreamState>,
    pub reasoning_order: Vec<String>,
    pub completed_reasoning: HashSet<String>,
    pub tools: HashMap<String, ToolCallRecord>,
    pub command_output: HashMap<String, String>,
    pub last_command_delta: HashMap<String, String>,
    pub started_compactions: HashSet<String>,
    /// `completed` | `failed` | `cancelled`
    pub outcome: Option<String>,
    pub stop_reason: Option<String>,
    pub error: Option<String>,
    /// Set once a terminal notification (`turn/completed` or a non-retryable
    /// `error`) was processed.
    pub terminal: bool,
    /// Runner session id (goal tool fallback / subagent records).
    pub session_id: Option<String>,
    pub goal: crate::goal::GoalState,
    pub diag: crate::diag::DiagState,
    pub subagents: crate::subagent::SubagentState,
    pub background: crate::background::BackgroundState,
}

impl CodexTurnState {
    pub fn new(turn_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            ..Default::default()
        }
    }
}

// ---------------------------------------------------------------------------
// Small JSON helpers (snake_case / camelCase tolerant, like the legacy TS)
// ---------------------------------------------------------------------------

fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn non_empty_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    str_at(v, key).filter(|s| !s.is_empty())
}

fn get_str(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| non_empty_str(v, k).map(String::from))
}

fn get_i64(v: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(x) = v.get(*key)
            && !x.is_null()
        {
            if let Some(n) = x.as_i64() {
                return Some(n);
            }
            if let Some(f) = x.as_f64()
                && f.is_finite()
            {
                return Some(f as i64);
            }
        }
    }
    None
}

fn get_bool(v: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|k| v.get(*k).and_then(|x| x.as_bool()))
}

fn object_at<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter()
        .find_map(|k| v.get(*k).filter(|x| x.is_object()))
}

fn extract_item_id(params: &Value) -> Option<String> {
    get_str(params, &["itemId", "item_id", "id"]).or_else(|| {
        params
            .get("item")
            .filter(|v| v.is_object())
            .and_then(|item| get_str(item, &["id", "itemId", "item_id"]))
    })
}

fn extract_turn_id(params: &Value) -> Option<String> {
    get_str(params, &["turnId", "turn_id"]).or_else(|| {
        params
            .get("turn")
            .filter(|v| v.is_object())
            .and_then(|turn| get_str(turn, &["id", "turnId", "turn_id"]))
    })
}

fn turn_id_from_start_result(result: &Value) -> Option<String> {
    result
        .get("turn")
        .and_then(|t| get_str(t, &["id", "turnId", "turn_id"]))
        .or_else(|| get_str(result, &["turnId", "turn_id"]))
}

fn extract_thread_id(params: &Value) -> Option<String> {
    get_str(params, &["threadId", "thread_id"]).or_else(|| {
        params
            .get("thread")
            .filter(|v| v.is_object())
            .and_then(|thread| get_str(thread, &["id", "threadId", "thread_id"]))
    })
}

/// Record thread/turn scope carried by a notification.
fn apply_scope(state: &mut CodexTurnState, params: &Value) {
    let thread_id = extract_thread_id(params).or_else(|| {
        object_at(params, &["tokenUsage", "token_usage"])
            .and_then(|u| get_str(u, &["threadId", "thread_id"]))
    });
    let turn_id = extract_turn_id(params).or_else(|| {
        object_at(params, &["tokenUsage", "token_usage"])
            .and_then(|u| get_str(u, &["turnId", "turn_id"]))
    });
    let main_thread = match (&state.thread_id, &thread_id) {
        (Some(current), Some(incoming)) => current == incoming,
        _ => true,
    };
    if let Some(thread_id) = thread_id
        && state.thread_id.is_none()
    {
        state.thread_id = Some(thread_id);
    }
    if main_thread && let Some(turn_id) = turn_id {
        state.native_turn_id = Some(turn_id);
    }
}

fn normalize_item_type(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn extract_text_from_content(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Array(entries) => {
            let mut chunks = String::new();
            for entry in entries {
                if let Some(text) = get_str(entry, &["text", "message", "content"])
                    && !text.is_empty()
                {
                    chunks.push_str(&text);
                }
            }
            if chunks.is_empty() {
                None
            } else {
                Some(chunks)
            }
        }
        _ => None,
    }
}

fn extract_item_text(item: &Value) -> Option<String> {
    get_str(item, &["text", "message"])
        .or_else(|| item.get("content").and_then(extract_text_from_content))
}

fn extract_reasoning_text(item: &Value) -> Option<String> {
    if let Some(direct) = extract_item_text(item) {
        return Some(direct);
    }
    let summary = item.get("summary_text").or_else(|| item.get("summaryText"));
    match summary {
        Some(Value::Array(entries)) => {
            let chunks: Vec<String> = entries
                .iter()
                .filter_map(|e| {
                    e.as_str()
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or_else(|| get_str(e, &["text"]))
                })
                .collect();
            if chunks.is_empty() {
                None
            } else {
                Some(chunks.join("\n"))
            }
        }
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn extract_command(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Array(parts) => {
            let joined: Vec<&str> = parts.iter().filter_map(|p| p.as_str()).collect();
            if joined.is_empty() {
                None
            } else {
                Some(joined.join(" "))
            }
        }
        _ => None,
    }
}

fn extract_command_field(item: &Value) -> Option<String> {
    item.get("command")
        .or_else(|| item.get("cmd"))
        .or_else(|| item.get("args"))
        .and_then(extract_command)
}

fn extract_error_text(value: Option<&Value>) -> Option<String> {
    let value = value?;
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Object(_) => get_str(value, &["message", "reason", "error"])
            .or_else(|| serde_json::to_string(value).ok()),
        Value::Null => None,
        other => Some(other.to_string()),
    }
}

fn codex_error_info(params: &Value, error_obj: Option<&Value>) -> Option<String> {
    let value = params
        .get("codexErrorInfo")
        .or_else(|| params.get("codex_error_info"))
        .or_else(|| {
            error_obj.and_then(|e| {
                e.get("codexErrorInfo")
                    .or_else(|| e.get("codex_error_info"))
            })
        })?;
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Object(_) => get_str(value, &["type", "kind"]),
        _ => None,
    }
}

fn sanitize_stream_suffix(item_id: &str) -> String {
    item_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn ensure_stream<'a>(
    streams: &'a mut HashMap<String, StreamState>,
    order: &mut Vec<String>,
    turn_id: &str,
    prefix: &str,
    item_id: &str,
) -> &'a mut StreamState {
    if !streams.contains_key(item_id) {
        let stream_id = if order.is_empty() {
            format!("{prefix}-{turn_id}")
        } else {
            format!("{prefix}-{turn_id}-{}", sanitize_stream_suffix(item_id))
        };
        order.push(item_id.to_string());
        streams.insert(
            item_id.to_string(),
            StreamState {
                stream_id,
                ..Default::default()
            },
        );
    }
    streams.entry(item_id.to_string()).or_default()
}

fn make_event(
    state: &CodexTurnState,
    payload: BerryEventPayload,
    item: Option<&str>,
) -> AdapterEvent {
    let mut event = AdapterEvent::new(payload);
    if let Some(item) = item {
        event = event.with_item(item);
    }
    event.native_turn_id = state.native_turn_id.clone();
    event
}

fn stamp_codex_events(state: &CodexTurnState, mut events: Vec<AdapterEvent>) -> Vec<AdapterEvent> {
    for event in &mut events {
        if event.native_turn_id.is_none() {
            event.native_turn_id = state.native_turn_id.clone();
        }
    }
    events
}

fn provider_error_record(
    state: &CodexTurnState,
    message: impl Into<String>,
    code: Option<String>,
    retryable: Option<bool>,
) -> ErrorRecord {
    ErrorRecord {
        id: format!("err-{}", state.turn_id),
        kind: "provider_error".into(),
        message: message.into(),
        code,
        retryable,
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// Message / thinking streams
// ---------------------------------------------------------------------------

fn handle_agent_message_delta(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let Some(item_id) = extract_item_id(params) else {
        return vec![];
    };
    let Some(delta) = get_str(params, &["delta", "text", "message"]).filter(|s| !s.is_empty())
    else {
        return vec![];
    };
    let (stream_ref, offset) = {
        let stream = ensure_stream(
            &mut state.message_streams,
            &mut state.message_order,
            &state.turn_id,
            "msg",
            &item_id,
        );
        if stream.settled {
            return vec![];
        }
        // Legacy converter parity: app-server occasionally repeats the exact
        // same delta for an item; drop consecutive duplicates.
        if stream.last_delta.as_deref() == Some(delta.as_str()) {
            return vec![];
        }
        stream.last_delta = Some(delta.clone());
        let offset = stream.text.chars().count() as u64;
        stream.text.push_str(&delta);
        (StreamRef::text(stream.stream_id.clone()), offset)
    };
    vec![make_event(
        state,
        BerryEventPayload::MessageDelta {
            stream: stream_ref,
            offset,
            delta,
            revision: Some(1),
        },
        Some(&item_id),
    )]
}

fn handle_agent_message_completed(
    params: &Value,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let Some(item_id) =
        extract_item_id(params).or_else(|| get_str(item, &["id", "itemId", "item_id"]))
    else {
        return vec![];
    };
    if state.completed_messages.contains(&item_id) {
        return vec![];
    }
    let item_text = extract_item_text(item);
    let (stream_ref, buffered) = {
        let stream = ensure_stream(
            &mut state.message_streams,
            &mut state.message_order,
            &state.turn_id,
            "msg",
            &item_id,
        );
        (
            StreamRef::text(stream.stream_id.clone()),
            stream.text.clone(),
        )
    };
    let final_text = item_text
        .filter(|t| !t.is_empty())
        .or_else(|| (!buffered.is_empty()).then_some(buffered));
    let Some(final_text) = final_text else {
        return vec![];
    };
    if let Some(stream) = state.message_streams.get_mut(&item_id) {
        stream.settled = true;
        stream.last_delta = None;
    }
    state.completed_messages.insert(item_id.clone());
    vec![make_event(
        state,
        BerryEventPayload::MessageSettled {
            stream: stream_ref.clone(),
            item_id: Some(stream_ref.stream_id),
            final_text,
            supersedes_stream_id: None,
        },
        Some(&item_id),
    )]
}

fn handle_reasoning_delta(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let item_id = extract_item_id(params).unwrap_or_else(|| "reasoning".to_string());
    let Some(delta) = get_str(params, &["delta", "text", "message"]).filter(|s| !s.is_empty())
    else {
        return vec![];
    };
    let (stream_ref, offset) = {
        let stream = ensure_stream(
            &mut state.reasoning_streams,
            &mut state.reasoning_order,
            &state.turn_id,
            "think",
            &item_id,
        );
        if stream.settled {
            return vec![];
        }
        if stream.last_delta.as_deref() == Some(delta.as_str()) {
            return vec![];
        }
        stream.last_delta = Some(delta.clone());
        let offset = stream.text.chars().count() as u64;
        stream.text.push_str(&delta);
        (StreamRef::reasoning(stream.stream_id.clone()), offset)
    };
    vec![make_event(
        state,
        BerryEventPayload::ThinkingDelta {
            stream: stream_ref,
            offset,
            delta,
            revision: Some(1),
        },
        Some(&item_id),
    )]
}

fn handle_reasoning_completed(
    params: &Value,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let Some(item_id) =
        extract_item_id(params).or_else(|| get_str(item, &["id", "itemId", "item_id"]))
    else {
        return vec![];
    };
    if state.completed_reasoning.contains(&item_id) {
        return vec![];
    }
    let item_text = extract_reasoning_text(item);
    let (stream_ref, buffered) = {
        let stream = ensure_stream(
            &mut state.reasoning_streams,
            &mut state.reasoning_order,
            &state.turn_id,
            "think",
            &item_id,
        );
        (
            StreamRef::reasoning(stream.stream_id.clone()),
            stream.text.clone(),
        )
    };
    let final_text = item_text
        .filter(|t| !t.is_empty())
        .or_else(|| (!buffered.is_empty()).then_some(buffered));
    let Some(final_text) = final_text else {
        return vec![];
    };
    if let Some(stream) = state.reasoning_streams.get_mut(&item_id) {
        stream.settled = true;
        stream.last_delta = None;
    }
    state.completed_reasoning.insert(item_id.clone());
    vec![make_event(
        state,
        BerryEventPayload::ThinkingSettled {
            stream: stream_ref.clone(),
            item_id: Some(stream_ref.stream_id),
            final_text,
            supersedes_stream_id: None,
        },
        Some(&item_id),
    )]
}

/// Settle any still-open message/thinking streams (messages first, thinking
/// second) when a turn ends without explicit `item/completed` notifications.
pub fn flush_codex_streams(state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    for item_id in state.message_order.clone() {
        let Some(stream) = state.message_streams.get(&item_id) else {
            continue;
        };
        if stream.settled || stream.text.is_empty() {
            continue;
        }
        let stream_id = stream.stream_id.clone();
        let final_text = stream.text.clone();
        if let Some(stream) = state.message_streams.get_mut(&item_id) {
            stream.settled = true;
        }
        out.push(make_event(
            state,
            BerryEventPayload::MessageSettled {
                stream: StreamRef::text(stream_id.clone()),
                item_id: Some(stream_id),
                final_text,
                supersedes_stream_id: None,
            },
            Some(&item_id),
        ));
    }
    for item_id in state.reasoning_order.clone() {
        let Some(stream) = state.reasoning_streams.get(&item_id) else {
            continue;
        };
        if stream.settled || stream.text.is_empty() {
            continue;
        }
        let stream_id = stream.stream_id.clone();
        let final_text = stream.text.clone();
        if let Some(stream) = state.reasoning_streams.get_mut(&item_id) {
            stream.settled = true;
        }
        out.push(make_event(
            state,
            BerryEventPayload::ThinkingSettled {
                stream: StreamRef::reasoning(stream_id.clone()),
                item_id: Some(stream_id),
                final_text,
                supersedes_stream_id: None,
            },
            Some(&item_id),
        ));
    }
    out
}

// ---------------------------------------------------------------------------
// Tool items
// ---------------------------------------------------------------------------

fn merge_command_input(
    existing: Option<&Value>,
    command: Option<&str>,
    cwd: Option<&str>,
) -> Option<Value> {
    let mut map: Map<String, Value> = existing
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
    if let Some(command) = command {
        map.insert("command".into(), Value::String(command.to_string()));
    }
    if let Some(cwd) = cwd {
        map.insert("cwd".into(), Value::String(cwd.to_string()));
    }
    if map.is_empty() {
        None
    } else {
        Some(Value::Object(map))
    }
}

fn handle_command_started(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let command = extract_command_field(item);
    let cwd = get_str(item, &["cwd", "workingDirectory", "working_directory"]);
    let input = merge_command_input(None, command.as_deref(), cwd.as_deref());
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    record.name = Some("command_execution".into());
    record.native_name = Some("commandExecution".into());
    if command.is_some() {
        record.title = command;
    }
    record.kind = ToolKind::Execute;
    record.status = ToolStatus::InProgress;
    record.input = input;
    state.tools.insert(item_id.to_string(), record.clone());
    vec![make_event(
        state,
        BerryEventPayload::ToolStarted { tool: record },
        Some(item_id),
    )]
}

fn handle_command_output_delta(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let Some(item_id) = extract_item_id(params) else {
        return vec![];
    };
    let Some(delta) = get_str(params, &["delta", "text", "output", "stdout"]) else {
        return vec![];
    };
    if delta.is_empty()
        || state.last_command_delta.get(&item_id).map(String::as_str) == Some(delta.as_str())
    {
        return vec![];
    }
    state
        .last_command_delta
        .insert(item_id.clone(), delta.clone());
    let output = {
        let buf = state.command_output.entry(item_id.clone()).or_default();
        buf.push_str(&delta);
        buf.clone()
    };
    // Output before `item/started` is buffered only (legacy converter parity).
    let Some(mut record) = state.tools.get(&item_id).cloned() else {
        return vec![];
    };
    record.call_id = item_id.clone();
    if record.native_call_id.is_none() {
        record.native_call_id = Some(item_id.clone());
    }
    record.output = Some(Value::String(output));
    state.tools.insert(item_id.clone(), record.clone());
    vec![make_event(
        state,
        BerryEventPayload::ToolOutput { tool: record },
        Some(&item_id),
    )]
}

fn is_failed_status(status: &str) -> bool {
    matches!(
        status.to_ascii_lowercase().as_str(),
        "failed" | "error" | "cancelled" | "canceled" | "declined" | "interrupted"
    )
}

fn handle_command_completed(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    if record.name.is_none() {
        record.name = Some("command_execution".into());
    }
    if record.native_name.is_none() {
        record.native_name = Some("commandExecution".into());
    }
    record.kind = ToolKind::Execute;
    let command = extract_command_field(item);
    let cwd = get_str(item, &["cwd", "workingDirectory", "working_directory"]);
    if command.is_some() || cwd.is_some() {
        record.input =
            merge_command_input(record.input.as_ref(), command.as_deref(), cwd.as_deref());
    }
    if record.title.is_none() {
        record.title = command;
    }
    let output = get_str(
        item,
        &[
            "aggregatedOutput",
            "aggregated_output",
            "output",
            "result",
            "stdout",
        ],
    )
    .or_else(|| state.command_output.get(item_id).cloned())
    .filter(|s| !s.is_empty());
    if let Some(output) = output {
        record.output = Some(Value::String(output));
    }
    let exit_code = get_i64(item, &["exitCode", "exit_code", "exitcode"]);
    let status = get_str(item, &["status", "state"]);
    let error = extract_error_text(item.get("error"));
    record.exit_code = exit_code;
    let failed = error.is_some()
        || exit_code.is_some_and(|c| c != 0)
        || status.as_deref().is_some_and(is_failed_status);
    record.status = if failed {
        ToolStatus::Failed
    } else {
        ToolStatus::Completed
    };
    if failed {
        record.error = Some(error.unwrap_or_else(|| {
            match exit_code {
                Some(code) => format!("exit code {code}"),
                None => status
                    .clone()
                    .unwrap_or_else(|| "command failed".to_string()),
            }
        }));
    } else {
        record.error = None;
    }
    let error_text = record.error.clone();
    state.tools.insert(item_id.to_string(), record.clone());
    state.command_output.remove(item_id);
    state.last_command_delta.remove(item_id);
    let payload = if failed {
        BerryEventPayload::ToolFailed { tool: record }
    } else {
        BerryEventPayload::ToolCompleted { tool: record }
    };
    let mut out = vec![make_event(state, payload, Some(item_id))];
    let tracked_open = state.background.tasks.get(item_id).is_some_and(|task| {
        matches!(
            task.status.as_str(),
            "running" | "monitoring" | "waiting" | "blocked" | "unknown"
        )
    });
    if tracked_open {
        let outcome = if failed { "failed" } else { "completed" };
        let now = crate::turn::now_ms();
        out.extend(state.background.finished(
            item_id,
            outcome,
            exit_code,
            error_text.as_deref(),
            now,
        ));
    }
    out
}

fn parse_change_entry(entry: &Value) -> Option<FileChange> {
    let obj = entry.as_object()?;
    let path = get_str(entry, &["path"]).unwrap_or_default();
    let operation = obj
        .get("kind")
        .and_then(|kind| {
            kind.as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| get_str(kind, &["type", "kind"]))
        })
        .or_else(|| get_str(entry, &["type", "operation"]))
        .or_else(|| {
            obj.get("move_path")
                .and_then(|v| v.as_str())
                .map(|_| "move".to_string())
        });
    let diff = get_str(entry, &["diff", "unified_diff", "unifiedDiff"]);
    Some(FileChange {
        path,
        operation,
        old_text: get_str(entry, &["old_text", "oldText", "old"]),
        new_text: get_str(entry, &["new_text", "newText", "new"]),
        diff,
    })
}

fn parse_change_map_entry(path: &str, value: &Value) -> Option<FileChange> {
    if let Some(diff) = value.as_str().filter(|s| !s.is_empty()) {
        return Some(FileChange {
            path: path.to_string(),
            operation: None,
            old_text: None,
            new_text: None,
            diff: Some(diff.to_string()),
        });
    }
    let obj = value.as_object()?;
    let operation = get_str(value, &["type", "operation"]).or_else(|| {
        obj.get("kind").and_then(|kind| {
            kind.as_str()
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or_else(|| get_str(kind, &["type", "kind"]))
        })
    });
    let diff = get_str(value, &["unified_diff", "unifiedDiff", "diff"]);
    Some(FileChange {
        path: path.to_string(),
        operation,
        old_text: get_str(value, &["old_text", "oldText", "old"]),
        new_text: get_str(value, &["new_text", "newText", "new"]),
        diff,
    })
}

fn parse_file_changes(item: &Value) -> Vec<FileChange> {
    let raw = item
        .get("changes")
        .or_else(|| item.get("change"))
        .or_else(|| item.get("diff"));
    match raw {
        Some(Value::Array(entries)) => entries.iter().filter_map(parse_change_entry).collect(),
        Some(Value::Object(map)) => map
            .iter()
            .filter_map(|(path, value)| parse_change_map_entry(path, value))
            .collect(),
        Some(Value::String(diff)) if !diff.is_empty() => vec![FileChange {
            path: String::new(),
            operation: None,
            old_text: None,
            new_text: None,
            diff: Some(diff.clone()),
        }],
        _ => vec![],
    }
}

fn file_change_title(changes: &[FileChange]) -> String {
    let paths: Vec<&str> = changes
        .iter()
        .map(|c| c.path.as_str())
        .filter(|p| !p.is_empty())
        .collect();
    if paths.is_empty() {
        "file_change".to_string()
    } else {
        paths.join(", ")
    }
}

fn handle_file_change_started(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let changes = parse_file_changes(item);
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    record.name = Some("file_change".into());
    record.native_name = Some("fileChange".into());
    record.title = Some(file_change_title(&changes));
    record.kind = ToolKind::Edit;
    record.status = ToolStatus::InProgress;
    if !changes.is_empty() {
        record.changes = Some(changes);
    }
    state.tools.insert(item_id.to_string(), record.clone());
    vec![make_event(
        state,
        BerryEventPayload::ToolStarted { tool: record },
        Some(item_id),
    )]
}

fn handle_file_change_completed(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    if record.name.is_none() {
        record.name = Some("file_change".into());
    }
    if record.native_name.is_none() {
        record.native_name = Some("fileChange".into());
    }
    record.kind = ToolKind::Edit;
    let changes = parse_file_changes(item);
    if !changes.is_empty() {
        record.changes = Some(changes);
    }
    if record.title.is_none() {
        record.title = Some(file_change_title(record.changes.as_deref().unwrap_or(&[])));
    }
    let status = get_str(item, &["status", "state"]);
    let error = extract_error_text(item.get("error"));
    let success = get_bool(item, &["success", "ok", "applied"]);
    let failed = success == Some(false)
        || error.is_some()
        || status.as_deref().is_some_and(is_failed_status);
    record.status = if failed {
        ToolStatus::Failed
    } else {
        ToolStatus::Completed
    };
    let mut output = Map::new();
    output.insert("success".into(), Value::Bool(!failed));
    if let Some(stdout) = get_str(item, &["stdout", "output"]) {
        output.insert("stdout".into(), Value::String(stdout));
    }
    if let Some(stderr) = get_str(item, &["stderr"]) {
        output.insert("stderr".into(), Value::String(stderr));
    }
    record.output = Some(Value::Object(output));
    if failed {
        record.error = Some(error.unwrap_or_else(|| {
            status
                .clone()
                .unwrap_or_else(|| "file change failed".to_string())
        }));
    } else {
        record.error = None;
    }
    state.tools.insert(item_id.to_string(), record.clone());
    let payload = if failed {
        BerryEventPayload::ToolFailed { tool: record }
    } else {
        BerryEventPayload::ToolCompleted { tool: record }
    };
    vec![make_event(state, payload, Some(item_id))]
}

fn mcp_tool_identity(item: &Value) -> (Option<String>, Option<String>, Option<String>) {
    let server = get_str(item, &["server", "serverName", "server_name"]);
    let tool = get_str(item, &["tool", "toolName", "tool_name", "name"]);
    let name = match (server.as_deref(), tool.as_deref()) {
        (Some(server), Some(tool)) => format!("mcp__{server}__{tool}"),
        (None, Some(tool)) => tool.to_string(),
        (Some(server), None) => format!("mcp__{server}"),
        (None, None) => "mcp_tool_call".to_string(),
    };
    (server, tool, Some(name))
}

fn handle_mcp_started(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let (server, tool, name) = mcp_tool_identity(item);
    let name = name.unwrap_or_else(|| "mcp_tool_call".into());
    let arguments = item
        .get("arguments")
        .or_else(|| item.get("input"))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    record.native_name = tool.clone();
    record.title = Some(match (server.as_deref(), tool.as_deref()) {
        (Some(server), Some(tool)) => format!("{server} / {tool}"),
        _ => name.clone(),
    });
    record.name = Some(name);
    record.kind = ToolKind::Other;
    record.status = ToolStatus::InProgress;
    record.input = Some(arguments);
    state.tools.insert(item_id.to_string(), record.clone());
    vec![make_event(
        state,
        BerryEventPayload::ToolStarted { tool: record },
        Some(item_id),
    )]
}

fn handle_mcp_completed(
    item_id: &str,
    item: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let (_server, tool, name) = mcp_tool_identity(item);
    let mut record = state.tools.get(item_id).cloned().unwrap_or_default();
    record.call_id = item_id.to_string();
    record.native_call_id = Some(item_id.to_string());
    if record.name.is_none() {
        record.name = Some(name.unwrap_or_else(|| "mcp_tool_call".into()));
    }
    if record.native_name.is_none() {
        record.native_name = tool;
    }
    record.kind = ToolKind::Other;
    let status = get_str(item, &["status", "state"]);
    let own_error = extract_error_text(item.get("error").filter(|v| !v.is_null()));
    let result = item.get("result");
    let (mut failed, mut error, output) = if let Some(err) = own_error {
        (true, Some(err.clone()), Some(Value::String(err)))
    } else if let Some(result) = result {
        if let Some(err) = result.get("Err") {
            let text = extract_error_text(Some(err)).unwrap_or_else(|| err.to_string());
            (true, Some(text.clone()), Some(Value::String(text)))
        } else if let Some(ok) = result.get("Ok") {
            (false, None, Some(ok.clone()))
        } else {
            (false, None, Some(result.clone()))
        }
    } else {
        (false, None, None)
    };
    if status.as_deref().is_some_and(is_failed_status) {
        failed = true;
        if error.is_none() {
            error = Some(
                status
                    .clone()
                    .unwrap_or_else(|| "mcp tool call failed".to_string()),
            );
        }
    }
    record.status = if failed {
        ToolStatus::Failed
    } else {
        ToolStatus::Completed
    };
    record.output = output;
    record.error = error;
    state.tools.insert(item_id.to_string(), record.clone());
    let payload = if failed {
        BerryEventPayload::ToolFailed { tool: record }
    } else {
        BerryEventPayload::ToolCompleted { tool: record }
    };
    vec![make_event(state, payload, Some(item_id))]
}

// ---------------------------------------------------------------------------
// Plans / errors / usage / lifecycle
// ---------------------------------------------------------------------------

fn normalize_plan_status(value: Option<&str>) -> String {
    let raw = value
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
        .replace([' ', '-'], "_");
    match raw.as_str() {
        "completed" | "complete" | "done" => "completed".into(),
        "in_progress" | "inprogress" | "active" | "running" => "in_progress".into(),
        _ => "pending".into(),
    }
}

fn parse_plan_entries(value: &Value) -> Vec<PlanEntry> {
    let entries = match value {
        Value::Array(arr) => arr.clone(),
        Value::Object(obj) => ["plan", "items", "steps", "todos"]
            .iter()
            .find_map(|key| obj.get(*key).and_then(|v| v.as_array()).cloned())
            .unwrap_or_default(),
        _ => vec![],
    };
    let mut out = Vec::new();
    for entry in entries {
        if let Some(step) = entry.as_str() {
            if step.is_empty() {
                continue;
            }
            out.push(PlanEntry {
                content: step.to_string(),
                status: Some("pending".into()),
                ..Default::default()
            });
            continue;
        }
        let Some(content) = get_str(&entry, &["step", "content", "text", "title", "description"])
        else {
            continue;
        };
        out.push(PlanEntry {
            id: get_str(&entry, &["id"]),
            content,
            status: Some(normalize_plan_status(
                get_str(&entry, &["status", "state"]).as_deref(),
            )),
            priority: get_str(&entry, &["priority"]),
            active_form: get_str(&entry, &["activeForm", "active_form"]),
        });
    }
    out
}

fn plan_updated_event(
    state: &CodexTurnState,
    plan_id: String,
    kind: &str,
    entries: Option<Vec<PlanEntry>>,
    markdown: Option<String>,
) -> AdapterEvent {
    make_event(
        state,
        BerryEventPayload::PlanUpdated {
            plan: PlanRecord {
                plan_id: plan_id.clone(),
                kind: Some(kind.to_string()),
                status: None,
                entries,
                markdown,
                source: Some("codex".into()),
            },
        },
        Some(&plan_id),
    )
}

fn handle_plan_update(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let raw = params
        .get("plan")
        .or_else(|| params.get("update"))
        .or_else(|| params.get("items"))
        .or_else(|| params.get("steps"))
        .unwrap_or(params);
    let entries = parse_plan_entries(raw);
    let plan_id = format!("codex-plan-{}", state.turn_id);
    if entries.is_empty() {
        let had_plan_source = raw.is_array()
            || raw.as_object().is_some_and(|obj| {
                ["plan", "items", "steps", "todos"]
                    .iter()
                    .any(|key| obj.get(*key).is_some_and(Value::is_array))
            });
        if had_plan_source {
            return vec![make_event(
                state,
                BerryEventPayload::PlanRemoved {
                    plan_id: plan_id.clone(),
                },
                Some(&plan_id),
            )];
        }
        return vec![];
    }
    vec![plan_updated_event(
        state,
        plan_id,
        "todo_list",
        Some(entries),
        None,
    )]
}

fn handle_plan_item_completed(item: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let entries = if item.get("plan").is_some()
        || item.get("items").is_some()
        || item.get("steps").is_some()
        || item.get("todos").is_some()
    {
        parse_plan_entries(item)
    } else {
        Vec::new()
    };
    let text = get_str(item, &["text", "markdown"])
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let Some(item_id) = get_str(item, &["id", "itemId", "item_id"]) else {
        return vec![];
    };
    let plan_id = format!("codex-plan-{item_id}");
    if !entries.is_empty() {
        return vec![plan_updated_event(
            state,
            plan_id,
            "todo_list",
            Some(entries),
            None,
        )];
    }
    if let Some(markdown) = text {
        let mut event = plan_updated_event(state, plan_id, "proposed_plan", None, Some(markdown));
        if let AdapterEvent {
            payload: BerryEventPayload::PlanUpdated { plan },
            ..
        } = &mut event
        {
            plan.status = Some("proposed".into());
        }
        return vec![event];
    }
    let had_empty_plan = ["plan", "items", "steps", "todos"]
        .iter()
        .any(|key| item.get(*key).is_some_and(Value::is_array));
    if had_empty_plan {
        return vec![make_event(
            state,
            BerryEventPayload::PlanRemoved {
                plan_id: plan_id.clone(),
            },
            Some(&plan_id),
        )];
    }
    vec![]
}

fn handle_turn_started(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    if let Some(model) = get_str(params, &["model"]).or_else(|| {
        params
            .get("turn")
            .filter(|v| v.is_object())
            .and_then(|turn| get_str(turn, &["model"]))
    }) {
        state.model = Some(model);
    }
    // TurnRunner already emitted `turn.started`; no duplicate event here.
    vec![]
}

fn handle_turn_completed(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    let turn = params.get("turn").filter(|v| v.is_object());
    if let Some(turn_id) = get_str(params, &["turnId", "turn_id"])
        .or_else(|| turn.and_then(|t| get_str(t, &["id", "turnId", "turn_id"])))
    {
        state.native_turn_id = Some(turn_id);
    }
    let status = get_str(params, &["status"])
        .or_else(|| turn.and_then(|t| get_str(t, &["status"])))
        .map(|s| s.trim().to_ascii_lowercase());
    let error_obj = params
        .get("error")
        .filter(|v| v.is_object())
        .or_else(|| turn.and_then(|t| t.get("error").filter(|v| v.is_object())));
    let error_message = get_str(params, &["message", "reason"])
        .or_else(|| {
            params
                .get("error")
                .filter(|v| v.is_string())
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
        })
        .or_else(|| error_obj.and_then(|e| get_str(e, &["message", "reason"])));
    state.terminal = true;
    let mut out = match status.as_deref() {
        Some("interrupted") | Some("cancelled") | Some("canceled") => {
            state.outcome = Some("cancelled".into());
            state.stop_reason = Some("cancelled".into());
            state.error = None;
            vec![]
        }
        Some("failed") | Some("error") => {
            let message = error_message.unwrap_or_else(|| "codex turn failed".into());
            state.outcome = Some("failed".into());
            state.stop_reason = Some("failed".into());
            state.error = Some(message.clone());
            let code = codex_error_info(params, error_obj);
            vec![make_event(
                state,
                BerryEventPayload::ErrorOccurred {
                    error: provider_error_record(state, message, code, None),
                },
                None,
            )]
        }
        other => {
            state.outcome = Some("completed".into());
            state.stop_reason = Some(
                other
                    .filter(|s| !s.is_empty())
                    .unwrap_or("completed")
                    .to_string(),
            );
            state.error = None;
            state.diag.resolve()
        }
    };
    // Adapter handoff: command executions still open when the turn reaches a
    // terminal state become background tasks (Codex has no background terminal
    // inventory in this adapter yet).
    let now = crate::turn::now_ms();
    let open_tools: Vec<ToolCallRecord> = state
        .tools
        .values()
        .filter(|tool| {
            tool.kind == ToolKind::Execute
                && matches!(
                    tool.status,
                    ToolStatus::Pending | ToolStatus::InProgress | ToolStatus::AwaitingApproval
                )
        })
        .cloned()
        .collect();
    out.extend(
        state
            .background
            .handoff_open_tools(&open_tools, &HashMap::new(), now),
    );
    out
}

fn handle_error_notification(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let error_obj = params.get("error").filter(|v| v.is_object());
    let will_retry = get_bool(params, &["willRetry", "will_retry"])
        .or_else(|| error_obj.and_then(|e| get_bool(e, &["willRetry", "will_retry"])));
    // Retryable errors fold into error.retry (same message/attempt repeats are
    // dropped); the turn keeps running until a terminal failure arrives.
    if will_retry == Some(true) {
        let turn_id = state.turn_id.clone();
        return state.diag.codex_error_retry(params, &turn_id, None);
    }
    let message = get_str(params, &["message", "reason"])
        .or_else(|| error_obj.and_then(|e| get_str(e, &["message", "reason"])));
    let Some(message) = message else {
        return vec![];
    };
    apply_scope(state, params);
    let code = codex_error_info(params, error_obj);
    state.outcome = Some("failed".into());
    state.stop_reason = Some("failed".into());
    state.error = Some(message.clone());
    state.terminal = true;
    vec![make_event(
        state,
        BerryEventPayload::ErrorOccurred {
            error: provider_error_record(state, message, code, Some(false)),
        },
        None,
    )]
}

fn usage_from_params(params: &Value, state_model: Option<&str>) -> Option<UsageRecord> {
    let usage = params
        .get("tokenUsage")
        .or_else(|| params.get("token_usage"))
        .or_else(|| params.get("usage"))
        .or_else(|| params.get("info"))
        .unwrap_or(params);
    // Prefer the most recent request's usage (`last`), fall back to `total`.
    let source = [
        "last",
        "lastTokenUsage",
        "last_token_usage",
        "turn",
        "turnUsage",
        "total",
        "totalTokenUsage",
        "total_token_usage",
    ]
    .iter()
    .find_map(|key| usage.get(*key).filter(|v| v.is_object()))
    .unwrap_or(usage);
    let input_tokens = get_i64(source, &["input_tokens", "inputTokens"])?;
    let output_tokens = get_i64(source, &["output_tokens", "outputTokens"])?;
    let cache_read_tokens = get_i64(
        source,
        &[
            "cached_input_tokens",
            "cachedInputTokens",
            "cache_read_input_tokens",
            "cacheReadInputTokens",
            "cacheReadTokens",
            "cache_read_tokens",
        ],
    );
    let cache_creation_tokens = get_i64(
        source,
        &[
            "cache_write_input_tokens",
            "cacheWriteInputTokens",
            "cache_creation_input_tokens",
            "cacheCreationInputTokens",
            "cacheCreationTokens",
            "cache_creation_tokens",
        ],
    );
    let thought_tokens = get_i64(
        source,
        &[
            "reasoning_output_tokens",
            "reasoningOutputTokens",
            "reasoning_tokens",
            "thought_tokens",
            "thoughtTokens",
        ],
    );
    let total_tokens =
        get_i64(source, &["total_tokens", "totalTokens"]).or(Some(input_tokens + output_tokens));
    let context_tokens = get_i64(usage, &["contextTokens", "context_tokens"])
        .or_else(|| get_i64(source, &["contextTokens", "context_tokens"]))
        .or(Some(input_tokens));
    let context_window = get_i64(usage, &["modelContextWindow", "model_context_window"])
        .or_else(|| get_i64(params, &["modelContextWindow", "model_context_window"]));
    let model = get_str(params, &["model"])
        .or_else(|| get_str(usage, &["model"]))
        .or_else(|| state_model.map(String::from));
    Some(UsageRecord {
        input_tokens,
        output_tokens,
        total_tokens,
        thought_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        context_tokens,
        context_window,
        model,
    })
}

fn handle_token_usage(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    let Some(usage) = usage_from_params(params, state.model.as_deref()) else {
        return vec![];
    };
    vec![make_event(
        state,
        BerryEventPayload::UsageUpdated { usage },
        None,
    )]
}

// ---------------------------------------------------------------------------
// item/started + item/completed dispatch
// ---------------------------------------------------------------------------

fn handle_item_event(
    method: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let item = params
        .get("item")
        .filter(|v| v.is_object())
        .unwrap_or(params);
    let Some(item_type_raw) = get_str(item, &["type", "itemType", "kind"]) else {
        return vec![];
    };
    let item_type = normalize_item_type(&item_type_raw);
    let Some(item_id) =
        extract_item_id(params).or_else(|| get_str(item, &["id", "itemId", "item_id"]))
    else {
        return vec![];
    };
    let started = method == "item/started";
    match item_type.as_str() {
        "agentmessage" => {
            if started {
                vec![]
            } else {
                handle_agent_message_completed(params, item, state)
            }
        }
        "reasoning" => {
            if started {
                vec![]
            } else {
                handle_reasoning_completed(params, item, state)
            }
        }
        "commandexecution" => {
            if started {
                let mut out = handle_command_started(&item_id, item, state);
                let monitor = get_bool(item, &["monitor"]).unwrap_or(false);
                let background = monitor
                    || get_bool(
                        item,
                        &[
                            "background",
                            "isBackground",
                            "is_background",
                            "backgrounded",
                        ],
                    )
                    .unwrap_or(false);
                if background && let Some(record) = state.tools.get(&item_id).cloned() {
                    let input = record.input.clone().unwrap_or_else(|| json!({}));
                    let semantic = if monitor {
                        "monitor"
                    } else {
                        "command_execution"
                    };
                    out.extend(state.background.on_background_tool_start(
                        &item_id,
                        semantic,
                        &input,
                        &record,
                        crate::turn::now_ms(),
                    ));
                }
                stamp_codex_events(state, out)
            } else {
                let out = handle_command_completed(&item_id, item, state);
                stamp_codex_events(state, out)
            }
        }
        "filechange" => {
            if started {
                handle_file_change_started(&item_id, item, state)
            } else {
                handle_file_change_completed(&item_id, item, state)
            }
        }
        "mcptoolcall" => {
            if started {
                handle_mcp_started(&item_id, item, state)
            } else {
                handle_mcp_completed(&item_id, item, state)
            }
        }
        "plan" | "todo" | "todolist" => {
            if started {
                vec![]
            } else {
                handle_plan_item_completed(item, state)
            }
        }
        "contextcompaction" => {
            if started {
                if state.started_compactions.insert(item_id.clone()) {
                    vec![make_event(
                        state,
                        BerryEventPayload::CompactionStarted {
                            compaction_id: Some(item_id.clone()),
                            trigger: None,
                        },
                        Some(&item_id),
                    )]
                } else {
                    vec![]
                }
            } else {
                let failed = get_str(item, &["status", "state"])
                    .is_some_and(|s| is_failed_status(&s))
                    || item.get("error").is_some_and(|v| !v.is_null());
                let error = get_str(item, &["error", "errorMessage", "error_message"]);
                let out = crate::compaction::codex_compaction_end_events(
                    &item_id,
                    item,
                    failed,
                    error.as_deref(),
                );
                stamp_codex_events(state, out)
            }
        }
        "collabagenttoolcall" => {
            let turn_id = state.turn_id.clone();
            let session_id = state
                .session_id
                .clone()
                .or_else(|| state.thread_id.clone())
                .unwrap_or_default();
            let out = state.subagents.codex_collab_item(
                item,
                started,
                &turn_id,
                &session_id,
                crate::turn::now_ms(),
            );
            stamp_codex_events(state, out)
        }
        _ => {
            tracing::debug!(
                target: "berry_runner::codex",
                method,
                item_type = %item_type_raw,
                "ignoring unimplemented codex item type"
            );
            vec![]
        }
    }
}

// ---------------------------------------------------------------------------
// Wrapped legacy notifications (`codex/event/*`)
// ---------------------------------------------------------------------------

fn parse_wrapped_codex_event(
    wrapped_type: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    let Some(msg) = params.get("msg").filter(|v| v.is_object()) else {
        return vec![];
    };
    let msg_type = get_str(msg, &["type"]).unwrap_or_else(|| wrapped_type.to_string());
    let thread_id = get_str(msg, &["thread_id", "threadId"]).or_else(|| extract_thread_id(msg));
    let turn_id = get_str(msg, &["turn_id", "turnId"]).or_else(|| extract_turn_id(msg));
    let mut scope = Map::new();
    if let Some(thread_id) = &thread_id {
        scope.insert("threadId".into(), Value::String(thread_id.clone()));
    }
    if let Some(turn_id) = &turn_id {
        scope.insert("turnId".into(), Value::String(turn_id.clone()));
    }
    let synthesize = |extra: Value| -> Value {
        let mut merged = scope.clone();
        if let Some(extra) = extra.as_object() {
            for (k, v) in extra {
                merged.insert(k.clone(), v.clone());
            }
        }
        Value::Object(merged)
    };
    match msg_type.as_str() {
        "item_started" | "item_completed" => {
            let item = msg
                .get("item")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            let mut extra = Map::new();
            extra.insert("item".into(), item.clone());
            if let Some(item_id) = get_str(msg, &["item_id", "itemId", "id"])
                .or_else(|| get_str(&item, &["id", "itemId", "item_id"]))
            {
                extra.insert("itemId".into(), Value::String(item_id));
            }
            let params = synthesize(Value::Object(extra));
            let method = if msg_type == "item_started" {
                "item/started"
            } else {
                "item/completed"
            };
            handle_item_event(method, &params, state)
        }
        "agent_message_delta" | "agent_message_content_delta" => {
            let item_id = get_str(msg, &["item_id", "itemId", "id"])
                .unwrap_or_else(|| "agent-message".into());
            let Some(delta) = get_str(msg, &["delta", "text", "message"]) else {
                return vec![];
            };
            let params = synthesize(json!({"itemId": item_id, "delta": delta}));
            handle_agent_message_delta(&params, state)
        }
        "reasoning_content_delta" => {
            let item_id =
                get_str(msg, &["item_id", "itemId", "id"]).unwrap_or_else(|| "reasoning".into());
            let Some(delta) = get_str(msg, &["delta", "text", "message"]) else {
                return vec![];
            };
            let params = synthesize(json!({"itemId": item_id, "delta": delta}));
            handle_reasoning_delta(&params, state)
        }
        "exec_command_output_delta" => {
            let item_id = get_str(msg, &["call_id", "callId", "item_id", "itemId", "id"]);
            let Some(item_id) = item_id else {
                return vec![];
            };
            let Some(delta) = get_str(msg, &["delta", "output", "stdout", "text"]) else {
                return vec![];
            };
            let params = synthesize(json!({"itemId": item_id, "delta": delta}));
            handle_command_output_delta(&params, state)
        }
        "error" => {
            let error_obj = msg.get("error").filter(|v| v.is_object());
            let will_retry = get_bool(msg, &["will_retry", "willRetry"])
                .or_else(|| error_obj.and_then(|e| get_bool(e, &["will_retry", "willRetry"])));
            if will_retry == Some(true) {
                let turn_id = state.turn_id.clone();
                return state
                    .diag
                    .codex_error_retry(&synthesize(msg.clone()), &turn_id, None);
            }
            let message = get_str(msg, &["message", "reason"])
                .or_else(|| error_obj.and_then(|e| get_str(e, &["message", "reason"])));
            let Some(message) = message else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            let code = codex_error_info(msg, error_obj);
            state.outcome = Some("failed".into());
            state.stop_reason = Some("failed".into());
            state.error = Some(message.clone());
            state.terminal = true;
            vec![make_event(
                state,
                BerryEventPayload::ErrorOccurred {
                    error: provider_error_record(state, message, code, None),
                },
                None,
            )]
        }
        "plan_update" => {
            let raw = msg
                .get("plan")
                .or_else(|| msg.get("update"))
                .or_else(|| msg.get("items"))
                .or_else(|| msg.get("steps"))
                .unwrap_or(msg);
            let entries = parse_plan_entries(raw);
            if entries.is_empty() {
                return vec![];
            }
            let params = synthesize(json!({}));
            apply_scope(state, &params);
            let plan_id = format!("codex-plan-{}", state.turn_id);
            vec![plan_updated_event(
                state,
                plan_id,
                "todo_list",
                Some(entries),
                None,
            )]
        }
        "task_started" => {
            apply_scope(state, &synthesize(json!({})));
            if let Some(turn_id) = turn_id {
                state.native_turn_id = Some(turn_id);
            }
            vec![]
        }
        "task_complete" => {
            let Some(_turn_id) = turn_id else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            state.outcome = Some("completed".into());
            state.stop_reason = Some("completed".into());
            state.error = None;
            state.terminal = true;
            vec![]
        }
        "turn_aborted" => {
            let Some(_turn_id) = turn_id else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            state.outcome = Some("cancelled".into());
            state.stop_reason = Some("cancelled".into());
            state.error = None;
            state.terminal = true;
            vec![]
        }
        "task_failed" => {
            let Some(_turn_id) = turn_id else {
                return vec![];
            };
            apply_scope(state, &synthesize(json!({})));
            let error = msg
                .get("error")
                .and_then(|v| {
                    v.as_str()
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .or_else(|| get_str(v, &["message"]))
                })
                .or_else(|| get_str(msg, &["message"]))
                .unwrap_or_else(|| "codex turn failed".to_string());
            state.outcome = Some("failed".into());
            state.stop_reason = Some("failed".into());
            state.error = Some(error.clone());
            state.terminal = true;
            vec![make_event(
                state,
                BerryEventPayload::ErrorOccurred {
                    error: provider_error_record(state, error, None, None),
                },
                None,
            )]
        }
        "context_compacted" => {
            if let Some(thread_id) = thread_id {
                let out =
                    crate::compaction::codex_compaction_end_events(&thread_id, msg, false, None);
                stamp_codex_events(state, out)
            } else {
                vec![]
            }
        }
        "thread_goal_updated" => {
            let goal = msg.get("goal").cloned().unwrap_or(Value::Null);
            let params = synthesize(json!({ "goal": goal }));
            let out = state.goal.handle_codex_goal_updated(
                &params,
                state.native_turn_id.clone().as_deref(),
                crate::turn::now_ms(),
            );
            stamp_codex_events(state, out)
        }
        "thread_goal_cleared" => {
            let params = synthesize(json!({}));
            let out = state.goal.handle_codex_goal_cleared(&params);
            stamp_codex_events(state, out)
        }
        _ => {
            tracing::debug!(
                target: "berry_runner::codex",
                method = %format!("codex/event/{wrapped_type}"),
                "ignoring unhandled wrapped codex event"
            );
            vec![]
        }
    }
}

// ---------------------------------------------------------------------------
// Pure notification parser
// ---------------------------------------------------------------------------

fn raw_item_text(value: &Value, keys: &[&str]) -> Option<String> {
    let obj = value.as_object()?;
    keys.iter()
        .find_map(|key| obj.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn raw_item_error(value: &Value) -> Option<String> {
    let obj = value.as_object()?;
    if let Some(error) = obj.get("error") {
        if let Some(text) = error.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(text.to_string());
        }
        if let Some(text) = error
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(text.to_string());
        }
    }
    raw_item_text(value, &["errorMessage", "error_message"])
}

fn handle_raw_response_item(params: &Value, state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let Some(item) = params.get("item").filter(|v| v.is_object()) else {
        return vec![];
    };
    let Some(item_type_raw) = get_str(item, &["type"]) else {
        return vec![];
    };
    let item_type = normalize_item_type(&item_type_raw);
    let call_id = get_str(item, &["call_id", "callId", "id"]);
    let turn_id = state.turn_id.clone();
    let session_id = state
        .session_id
        .clone()
        .or_else(|| state.thread_id.clone())
        .unwrap_or_default();
    match item_type.as_str() {
        "functioncall" => {
            let Some(call_id) = call_id else {
                return vec![];
            };
            let Some(name) = get_str(item, &["name", "tool"]) else {
                return vec![];
            };
            let Some(tool) = crate::subagent::codex_collab_tool_name(&json!({"tool": name})) else {
                return vec![];
            };
            if !matches!(tool.as_str(), "spawn_agent" | "resume_agent") {
                return vec![];
            }
            let args = match item.get("arguments") {
                Some(Value::String(text)) => {
                    serde_json::from_str::<Value>(text).unwrap_or(Value::Null)
                }
                Some(value) => value.clone(),
                None => Value::Null,
            };
            let task_name = get_str(&args, &["task_name", "taskName", "name"]);
            let prompt = get_str(&args, &["message", "prompt", "task"]);
            let title = task_name
                .clone()
                .or_else(|| prompt.clone().map(|p| p.chars().take(100).collect()))
                .unwrap_or_else(|| "Agent".to_string());
            let record = berry_protocol::SubagentRecord {
                agent_id: call_id.clone(),
                parent_agent_id: None,
                session_id: (!session_id.is_empty()).then(|| session_id.clone()),
                turn_id: (!turn_id.is_empty()).then(|| turn_id.clone()),
                origin: Some("provider_native".to_string()),
                driver: Some("codex".to_string()),
                title: Some(title),
                prompt,
                agent_type: get_str(&args, &["agent_type", "agentType", "subagent_type"]),
                model: get_str(&args, &["model"]),
                status: "running".to_string(),
                workflow_id: None,
                result: None,
                error: None,
                tokens: None,
            };
            let out = state.subagents.start_record(record);
            stamp_codex_events(state, out)
        }
        "functioncalloutput" => {
            let Some(call_id) = call_id else {
                return vec![];
            };
            if !state.subagents.active.contains_key(&call_id) {
                return vec![];
            }
            let is_error = get_bool(item, &["is_error", "isError"]).unwrap_or(false);
            let error = raw_item_error(item);
            let output = raw_item_text(item, &["output", "result", "content", "text"])
                .or_else(|| error.clone());
            let out = state.subagents.finish_by_id(
                &call_id,
                output.as_deref(),
                is_error || error.is_some(),
            );
            stamp_codex_events(state, out)
        }
        "subagent" | "agentrun" => {
            let Some(agent_id) = get_str(
                item,
                &["agentId", "agent_id", "id", "threadId", "thread_id"],
            ) else {
                return vec![];
            };
            let status = crate::subagent::codex_agent_status(item);
            let message = crate::subagent::codex_agent_message(item)
                .or_else(|| get_str(item, &["summary", "result", "output"]));
            if status == "running" {
                if state.subagents.active.contains_key(&agent_id) {
                    return vec![];
                }
                let record = berry_protocol::SubagentRecord {
                    agent_id: agent_id.clone(),
                    parent_agent_id: get_str(item, &["parentAgentId", "parent_agent_id"]),
                    session_id: (!session_id.is_empty()).then(|| session_id.clone()),
                    turn_id: (!turn_id.is_empty()).then(|| turn_id.clone()),
                    origin: Some("provider_native".to_string()),
                    driver: Some("codex".to_string()),
                    title: get_str(item, &["title", "name", "prompt"]),
                    prompt: get_str(item, &["prompt", "input"]),
                    agent_type: get_str(item, &["agentType", "agent_type"]),
                    model: get_str(item, &["model"]),
                    status: "running".to_string(),
                    workflow_id: None,
                    result: None,
                    error: None,
                    tokens: None,
                };
                let out = state.subagents.start_record(record);
                stamp_codex_events(state, out)
            } else {
                let out =
                    state
                        .subagents
                        .finish_by_id(&agent_id, message.as_deref(), status == "failed");
                stamp_codex_events(state, out)
            }
        }
        _ => vec![],
    }
}

/// Parse one Codex app-server notification into adapter events, updating
/// `state` (stream buffers, tool records, turn outcome). Unknown methods are
/// ignored (logged at debug level) and never panic.
pub fn parse_codex_notification(
    method: &str,
    params: &Value,
    state: &mut CodexTurnState,
) -> Vec<AdapterEvent> {
    if let Some(wrapped) = method.strip_prefix("codex/event/") {
        return parse_wrapped_codex_event(wrapped, params, state);
    }
    match method {
        "item/agentMessage/delta" => {
            apply_scope(state, params);
            handle_agent_message_delta(params, state)
        }
        "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
            apply_scope(state, params);
            handle_reasoning_delta(params, state)
        }
        "item/reasoning/summaryPartAdded" => {
            // No section-break event in the unified protocol; ignore.
            vec![]
        }
        "item/commandExecution/outputDelta" => {
            apply_scope(state, params);
            handle_command_output_delta(params, state)
        }
        "item/started" => {
            apply_scope(state, params);
            handle_item_event("item/started", params, state)
        }
        "item/completed" => {
            apply_scope(state, params);
            handle_item_event("item/completed", params, state)
        }
        "turn/started" => handle_turn_started(params, state),
        "turn/completed" => handle_turn_completed(params, state),
        "turn/plan/updated" => {
            apply_scope(state, params);
            handle_plan_update(params, state)
        }
        "thread/tokenUsage/updated"
        | "turn/tokenUsage/updated"
        | "tokenUsage/updated"
        | "usage/updated" => handle_token_usage(params, state),
        "turn/diff/updated" => {
            apply_scope(state, params);
            let diff = get_str(params, &["diff", "unified_diff", "unifiedDiff"]);
            match diff {
                Some(diff) => vec![make_event(
                    state,
                    BerryEventPayload::ArtifactDiff {
                        call_id: None,
                        path: None,
                        diff: Some(diff),
                    },
                    None,
                )],
                None => vec![],
            }
        }
        "account/rateLimits/updated" => {
            apply_scope(state, params);
            vec![make_event(
                state,
                BerryEventPayload::UsageRateLimit {
                    info: params.clone(),
                },
                None,
            )]
        }
        "thread/started" | "thread/resumed" => {
            apply_scope(state, params);
            vec![]
        }
        "thread/goal/updated" => {
            apply_scope(state, params);
            let turn_id = state
                .native_turn_id
                .clone()
                .or_else(|| extract_turn_id(params));
            let out = state.goal.handle_codex_goal_updated(
                params,
                turn_id.as_deref(),
                crate::turn::now_ms(),
            );
            stamp_codex_events(state, out)
        }
        "thread/goal/cleared" => {
            apply_scope(state, params);
            let out = state.goal.handle_codex_goal_cleared(params);
            stamp_codex_events(state, out)
        }
        "thread/compacted" => {
            apply_scope(state, params);
            let thread_id = extract_thread_id(params).or_else(|| state.thread_id.clone());
            match thread_id {
                Some(id) => {
                    let out =
                        crate::compaction::codex_compaction_end_events(&id, params, false, None);
                    stamp_codex_events(state, out)
                }
                None => vec![],
            }
        }
        "rawResponseItem/completed" => handle_raw_response_item(params, state),
        "thread/status/changed" => {
            apply_scope(state, params);
            let status = params
                .get("status")
                .filter(|v| v.is_object())
                .or_else(|| params.get("thread").and_then(|t| t.get("status")));
            let status_type = status
                .and_then(|s| get_str(s, &["type"]))
                .or_else(|| get_str(params, &["statusType", "status_type"]));
            if status_type.as_deref() == Some("systemError") {
                let message = status
                    .and_then(|s| get_str(s, &["message", "error"]))
                    .or_else(|| get_str(params, &["message", "error"]))
                    .unwrap_or_else(|| "Codex thread entered systemError".to_string());
                vec![make_event(
                    state,
                    BerryEventPayload::ErrorOccurred {
                        error: provider_error_record(state, message, None, None),
                    },
                    None,
                )]
            } else {
                vec![]
            }
        }
        "error" => {
            let out = handle_error_notification(params, state);
            stamp_codex_events(state, out)
        }
        _ => {
            tracing::debug!(
                target: "berry_runner::codex",
                method,
                "ignoring unhandled codex notification"
            );
            vec![]
        }
    }
}

/// Terminalize projections at turn end (dangling subagents / background
/// handoffs lost when the process exits / unresolved retry state).
pub fn flush_codex_turn(state: &mut CodexTurnState) -> Vec<AdapterEvent> {
    let now = crate::turn::now_ms();
    let mut out = Vec::new();
    out.extend(state.subagents.flush());
    out.extend(state.background.flush_lost("process_exit"));
    out.extend(state.diag.resolve());
    let _ = now;
    out
}

/// Convert the collected terminal state into the runner's normalized outcome.
pub fn outcome_from_state(state: &CodexTurnState) -> AdapterOutcome {
    match state.outcome.as_deref() {
        Some("completed") => AdapterOutcome {
            outcome: "completed".into(),
            stop_reason: state
                .stop_reason
                .clone()
                .or_else(|| Some("completed".into())),
            num_turns: None,
            error: None,
        },
        Some("cancelled") => AdapterOutcome {
            outcome: "cancelled".into(),
            stop_reason: state
                .stop_reason
                .clone()
                .or_else(|| Some("cancelled".into())),
            num_turns: None,
            error: None,
        },
        Some("failed") => AdapterOutcome {
            outcome: "failed".into(),
            stop_reason: state.stop_reason.clone(),
            num_turns: None,
            error: Some(
                state
                    .error
                    .clone()
                    .unwrap_or_else(|| "codex turn failed".to_string()),
            ),
        },
        _ => AdapterOutcome::failed("codex turn ended without an outcome"),
    }
}

// ---------------------------------------------------------------------------
// Reverse-request question bridge
// ---------------------------------------------------------------------------

/// Codex app-server server→client request methods answered through the shared
/// [`QuestionBroker`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexQuestionMethod {
    /// `item/tool/requestUserInput` (EXPERIMENTAL). Params:
    /// `{threadId, turnId, itemId, isBlocking, questions:[{id, header,
    /// question, isOther, isSecret, options?:[{label, description}]}]}`.
    /// Response: `{answers: {<questionId>: {answers: [<string>, ...]}}}`.
    RequestUserInput,
    /// `mcpServer/elicitation/request`. Params: `{serverName, threadId,
    /// turnId?, mode: "form"|"url"|..., message, requestedSchema?,
    /// elicitationId?, url?}`. Response: `{action: "accept"|"decline"|"cancel",
    /// content?}`.
    McpElicitation,
}

/// Map a server→client request method to the question bridge, or `None` for
/// other reverse requests (which still get JSON-RPC `-32601`).
pub fn codex_question_method(method: &str) -> Option<CodexQuestionMethod> {
    match method {
        "item/tool/requestUserInput" => Some(CodexQuestionMethod::RequestUserInput),
        "mcpServer/elicitation/request" => Some(CodexQuestionMethod::McpElicitation),
        _ => None,
    }
}

/// Build the `question.requested` adapter event (`channel: control`, item id
/// = request id).
pub fn codex_question_requested_event(question: QuestionRecord) -> AdapterEvent {
    let request_id = question.request_id.clone();
    AdapterEvent::new(BerryEventPayload::QuestionRequested { question })
        .with_item(request_id)
        .with_channel(Channel::Control)
}

/// Build the `question.resolved` adapter event.
pub fn codex_question_resolved_event(request_id: String, answers: Value) -> AdapterEvent {
    AdapterEvent::new(BerryEventPayload::QuestionResolved {
        request_id,
        answers: Some(answers),
    })
    .with_channel(Channel::Control)
}

/// Build the `question.cancelled` adapter event.
pub fn codex_question_cancelled_event(request_id: String, reason: &str) -> AdapterEvent {
    AdapterEvent::new(BerryEventPayload::QuestionCancelled {
        request_id,
        reason: Some(reason.to_string()),
    })
    .with_channel(Channel::Control)
}

/// Map one Codex `request_user_input` question into the web-next/Cursor
/// `{questions:[{id, prompt, options:[{id, label}]}]}` shape while preserving
/// the original header/question/isOther/isSecret metadata.
fn map_codex_question(question: &Value) -> Value {
    let id = get_str(question, &["id", "questionId", "key"]).unwrap_or_default();
    let header = get_str(question, &["header", "title"]);
    let question_text = get_str(question, &["question", "prompt", "message"]);
    let prompt = question_text
        .clone()
        .or_else(|| header.clone())
        .unwrap_or_else(|| id.clone());
    let options: Vec<Value> = question
        .get("options")
        .and_then(Value::as_array)
        .map(|options| {
            options
                .iter()
                .filter_map(|option| match option {
                    Value::String(label) => Some(json!({"id": label, "label": label})),
                    Value::Object(_) => {
                        let label = get_str(option, &["label", "title", "name", "text"])
                            .unwrap_or_default();
                        let option_id = get_str(option, &["id", "value", "optionId"])
                            .unwrap_or_else(|| label.clone());
                        let mut mapped = Map::new();
                        mapped.insert("id".into(), Value::String(option_id));
                        mapped.insert("label".into(), Value::String(label));
                        if let Some(description) = get_str(option, &["description", "desc"]) {
                            mapped.insert("description".into(), Value::String(description));
                        }
                        Some(Value::Object(mapped))
                    }
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default();
    let mut mapped = Map::new();
    mapped.insert("id".into(), Value::String(id));
    mapped.insert("prompt".into(), Value::String(prompt));
    if let Some(header) = header {
        mapped.insert("header".into(), Value::String(header));
    }
    if let Some(question_text) = question_text {
        mapped.insert("question".into(), Value::String(question_text));
    }
    for key in ["isOther", "isSecret"] {
        if let Some(flag) = question.get(key).filter(|v| v.is_boolean()) {
            mapped.insert(key.into(), flag.clone());
        }
    }
    mapped.insert("options".into(), Value::Array(options));
    Value::Object(mapped)
}

/// Build the [`QuestionRecord`] for a Codex reverse question request.
pub fn build_codex_question_record(
    method: CodexQuestionMethod,
    request_id: String,
    session_id: String,
    turn_id: String,
    params: &Value,
) -> QuestionRecord {
    match method {
        CodexQuestionMethod::RequestUserInput => {
            let tool_call_id = get_str(
                params,
                &[
                    "itemId",
                    "item_id",
                    "callId",
                    "call_id",
                    "toolCallId",
                    "tool_call_id",
                ],
            );
            let prompt = get_str(params, &["message", "prompt", "title"])
                .or_else(|| {
                    params
                        .get("questions")
                        .and_then(Value::as_array)
                        .and_then(|questions| questions.first())
                        .and_then(|first| {
                            get_str(first, &["question", "header", "prompt", "title"])
                        })
                })
                .unwrap_or_default();
            let fields = params
                .get("questions")
                .and_then(Value::as_array)
                .map(|questions| {
                    let mapped: Vec<Value> = questions.iter().map(map_codex_question).collect();
                    let mut fields = Map::new();
                    fields.insert("questions".into(), Value::Array(mapped));
                    if let Some(is_blocking) = params.get("isBlocking").filter(|v| v.is_boolean()) {
                        fields.insert("isBlocking".into(), is_blocking.clone());
                    }
                    Value::Object(fields)
                });
            QuestionRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id,
                prompt: Some(prompt),
                fields,
            }
        }
        CodexQuestionMethod::McpElicitation => {
            let request = unwrap_elicitation_params(params);
            let tool_call_id = get_str(
                request,
                &["elicitationId", "itemId", "item_id", "callId", "toolCallId"],
            )
            .or_else(|| {
                get_str(
                    params,
                    &["elicitationId", "itemId", "item_id", "callId", "toolCallId"],
                )
            });
            let prompt = get_str(request, &["message", "prompt", "title"])
                .or_else(|| get_str(params, &["message", "prompt", "title"]))
                .unwrap_or_default();
            let schema = request
                .get("requestedSchema")
                .filter(|v| v.is_object())
                .cloned();
            let url = get_str(request, &["url"]);
            let fields = match schema {
                Some(schema) => Some(schema),
                None => url.map(|url| {
                    json!({
                        "questions": [{
                            "id": "__mcp_url_confirmation",
                            "prompt": prompt,
                            "options": [{
                                "id": url,
                                "label": "Open sign-in page and continue",
                                "description": url,
                            }],
                            "required": true,
                        }],
                        "url": url,
                    })
                }),
            };
            QuestionRecord {
                request_id,
                session_id: Some(session_id),
                turn_id: Some(turn_id),
                tool_call_id,
                prompt: Some(prompt),
                fields,
            }
        }
    }
}

/// Some Codex versions wrap MCP elicitation payloads in a `request` object
/// (`{serverName, threadId, request:{mode, message, requestedSchema, ...}}`);
/// unwrap when present, mirroring the legacy TS `unwrapElicitationRequest`.
fn unwrap_elicitation_params(params: &Value) -> &Value {
    params
        .get("request")
        .filter(|v| v.is_object())
        .unwrap_or(params)
}

fn unwrap_codex_answers(answers: &Value) -> &Value {
    answers
        .get("answers")
        .filter(|inner| inner.is_object())
        .unwrap_or(answers)
}

fn codex_answer_strings(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s.clone()),
                Value::Bool(b) => Some(b.to_string()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .collect(),
        Value::String(s) => vec![s.clone()],
        Value::Bool(b) => vec![b.to_string()],
        Value::Number(n) => vec![n.to_string()],
        Value::Object(map) => map
            .get("answers")
            .filter(|v| v.is_array())
            .map(codex_answer_strings)
            .unwrap_or_default(),
        _ => vec![],
    }
}

fn const_values(value: &Value, keys: &[&str]) -> Option<Vec<Value>> {
    keys.iter().find_map(|key| {
        value.get(*key).and_then(Value::as_array).map(|items| {
            items
                .iter()
                .filter_map(|item| item.get("const").cloned())
                .collect()
        })
    })
}

fn elicitation_choice_values(property: &Value) -> Vec<Value> {
    if let Some(values) = property.get("enum").and_then(Value::as_array) {
        return values.clone();
    }
    if let Some(values) = const_values(property, &["oneOf"]) {
        return values;
    }
    let property_type = property.get("type").and_then(Value::as_str);
    if property_type == Some("array")
        && let Some(items) = property.get("items").filter(|v| v.is_object())
    {
        if let Some(values) = items.get("enum").and_then(Value::as_array) {
            return values.clone();
        }
        if let Some(values) = const_values(items, &["oneOf", "anyOf"]) {
            return values;
        }
        if items.get("type").and_then(Value::as_str) == Some("boolean") {
            return vec![Value::Bool(true), Value::Bool(false)];
        }
    }
    if property_type == Some("boolean") {
        return vec![Value::Bool(true), Value::Bool(false)];
    }
    vec![]
}

fn coerce_elicitation_value(value: &str, schema: &Value) -> Option<Value> {
    match schema.get("type").and_then(Value::as_str) {
        Some("boolean") => match value {
            "true" => Some(Value::Bool(true)),
            "false" => Some(Value::Bool(false)),
            _ => None,
        },
        Some("number") => value
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())
            .and_then(serde_json::Number::from_f64)
            .map(Value::Number),
        Some("integer") => value.parse::<i64>().ok().map(|n| Value::Number(n.into())),
        _ => Some(Value::String(value.to_string())),
    }
}

fn build_elicitation_content(params: &Value, answers: &Value) -> Value {
    let request = unwrap_elicitation_params(params);
    if request.get("mode").and_then(Value::as_str) == Some("url") {
        return json!({});
    }
    let Some(properties) = request
        .get("requestedSchema")
        .and_then(|schema| schema.get("properties"))
        .and_then(Value::as_object)
    else {
        return json!({});
    };
    let answer_map = unwrap_codex_answers(answers);
    let mut content = Map::new();
    for (id, property) in properties {
        let values = answer_map
            .get(id)
            .map(codex_answer_strings)
            .unwrap_or_default();
        let selected_values: Vec<String> = values
            .iter()
            .filter(|value| !value.starts_with("user_note: "))
            .cloned()
            .collect();
        let note = values
            .iter()
            .find_map(|value| value.strip_prefix("user_note: ").map(String::from));
        let selected = selected_values.first().cloned();
        let has_schema_choices = !elicitation_choice_values(property).is_empty();
        if has_schema_choices && selected.is_none() {
            continue;
        }
        let Some(value) = selected.or(note) else {
            continue;
        };
        if property.get("type").and_then(Value::as_str) == Some("array") {
            let item_schema = property.get("items").cloned().unwrap_or(Value::Null);
            let raw_values = if selected_values.is_empty() {
                vec![value]
            } else {
                selected_values
            };
            let coerced: Vec<Value> = raw_values
                .iter()
                .filter_map(|item| coerce_elicitation_value(item, &item_schema))
                .collect();
            content.insert(id.clone(), Value::Array(coerced));
        } else if let Some(coerced) = coerce_elicitation_value(&value, property) {
            content.insert(id.clone(), coerced);
        }
    }
    Value::Object(content)
}

/// Build the JSON-RPC `result` for an accepted answer.
pub fn codex_question_answer_response(
    method: CodexQuestionMethod,
    params: &Value,
    answers: &Value,
) -> Value {
    match method {
        CodexQuestionMethod::RequestUserInput => {
            let answer_map = unwrap_codex_answers(answers);
            let mut out = Map::new();
            if let Some(map) = answer_map.as_object() {
                for (id, value) in map {
                    out.insert(id.clone(), json!({"answers": codex_answer_strings(value)}));
                }
            }
            json!({"answers": out})
        }
        CodexQuestionMethod::McpElicitation => json!({
            "action": "accept",
            "content": build_elicitation_content(params, answers)
        }),
    }
}

/// Build the JSON-RPC `result` for a declined/cancelled/timed-out question.
///
/// `item/tool/requestUserInput` has no decline variant in the Codex protocol
/// (`ToolRequestUserInputResponse` is just `{answers}`); an empty answers map
/// is the schema-valid "no answer" result Codex feeds back to the model.
/// `mcpServer/elicitation/request` carries `action: "decline" | "cancel"`.
pub fn codex_question_cancel_response(method: CodexQuestionMethod, outcome: &str) -> Value {
    match method {
        CodexQuestionMethod::RequestUserInput => json!({"answers": {}}),
        CodexQuestionMethod::McpElicitation => {
            let action = if outcome == "decline" {
                "decline"
            } else {
                "cancel"
            };
            json!({"action": action, "content": null})
        }
    }
}

// ---------------------------------------------------------------------------
// JSON-RPC connection plumbing
// ---------------------------------------------------------------------------

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

struct Connection {
    writer: mpsc::UnboundedSender<String>,
    pending: PendingMap,
    next_id: AtomicU64,
}

impl Connection {
    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let key = id.to_string();
        let (tx, rx) = oneshot::channel();
        lock_or_recover(&self.pending).insert(key.clone(), tx);
        // jsonrpc-lite: legacy client omits the `jsonrpc` member.
        let frame = json!({"id": id, "method": method, "params": params});
        if self.writer.send(frame.to_string()).is_err() {
            lock_or_recover(&self.pending).remove(&key);
            return Err("codex app-server stdin is closed".into());
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err("codex app-server closed before responding".into()),
        }
    }

    fn send_value(&self, value: Value) {
        let _ = self.writer.send(value.to_string());
    }

    fn notify(&self, method: &str, params: Option<Value>) {
        let frame = match params {
            Some(params) => json!({"method": method, "params": params}),
            None => json!({"method": method}),
        };
        self.send_value(frame);
    }
}

fn id_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn emit_error(events: &crate::adapter::EventSink, turn_id: &str, message: &str) {
    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: ErrorRecord {
            id: format!("err-{turn_id}"),
            kind: "provider_error".into(),
            message: message.to_string(),
            ..Default::default()
        },
    }));
}

enum TurnSignal {
    Terminal,
    Eof,
}

struct ReaderCtx {
    conn: Arc<Connection>,
    events: crate::adapter::EventSink,
    state: Arc<Mutex<CodexTurnState>>,
    pending: PendingMap,
    signals: mpsc::UnboundedSender<TurnSignal>,
    saw_terminal: Mutex<bool>,
    /// Runner session id (`TurnContext.session_id`) stamped on questions.
    session_id: String,
    /// Runner turn id (`TurnContext.turn_id`) stamped on questions.
    turn_id: String,
    questions: Option<Arc<QuestionBroker>>,
    question_timeout: Duration,
    /// Child of the turn cancel token: wakes pending question waiters when the
    /// turn ends or is cancelled.
    question_cancel: CancellationToken,
    /// Spawned question waiters, awaited at turn end so their final
    /// `question.*` events are emitted before the adapter returns.
    question_tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
}

/// How a deferred question wait ended.
enum QuestionWait {
    Decision(Result<QuestionDecision, oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

async fn handle_codex_question(
    method: CodexQuestionMethod,
    id: Value,
    params: Value,
    ctx: &ReaderCtx,
) {
    let request_id = format!("q-{}", id_key(&id));
    // Broker waiters are bound to this session so a response addressed to
    // another session can never answer this question (M-04).
    let broker_session_id = ctx.session_id.clone();
    let record = build_codex_question_record(
        method,
        request_id.clone(),
        ctx.session_id.clone(),
        ctx.turn_id.clone(),
        &params,
    );

    let Some(broker) = ctx.questions.clone() else {
        // No broker wired (e.g. a bare TurnRunner without a hub): emit the
        // question then cancel it immediately instead of hanging the agent.
        let _ = ctx.events.send(codex_question_requested_event(record));
        let _ = ctx
            .events
            .send(codex_question_cancelled_event(request_id, "unavailable"));
        ctx.conn.send_value(json!({
            "id": id,
            "result": codex_question_cancel_response(method, "cancel")
        }));
        return;
    };

    // Register before emitting `question.requested` so a fast client answer
    // cannot race ahead of the waiter registration.
    let registration = broker
        .register(broker_session_id.clone(), request_id.clone())
        .await;
    let _ = ctx.events.send(codex_question_requested_event(record));

    let conn = ctx.conn.clone();
    let events = ctx.events.clone();
    let cancel = ctx.question_cancel.clone();
    let timeout = ctx.question_timeout;
    let request_id_task = request_id.clone();
    let session_id_task = broker_session_id;
    let rpc_id = id;
    let handle = tokio::spawn(async move {
        let outcome = tokio::select! {
            biased;
            res = registration.receiver => QuestionWait::Decision(res),
            _ = cancel.cancelled() => QuestionWait::Cancelled,
            _ = tokio::time::sleep(timeout) => QuestionWait::Timeout,
        };
        match outcome {
            QuestionWait::Decision(Ok(decision)) => match decision.answers {
                Some(answers) => {
                    let response = codex_question_answer_response(method, &params, &answers);
                    let _ = events.send(codex_question_resolved_event(request_id_task, answers));
                    conn.send_value(json!({
                        "id": rpc_id,
                        "result": response
                    }));
                }
                None => {
                    let _ =
                        events.send(codex_question_cancelled_event(request_id_task, "declined"));
                    conn.send_value(json!({
                        "id": rpc_id,
                        "result": codex_question_cancel_response(method, "decline")
                    }));
                }
            },
            QuestionWait::Decision(Err(_)) => {
                // Broker dropped the waiter (connection closed / cancel_all).
                let _ = events.send(codex_question_cancelled_event(request_id_task, "cancelled"));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_question_cancel_response(method, "cancel")
                }));
            }
            QuestionWait::Cancelled => {
                broker
                    .cancel_registration(
                        &session_id_task,
                        &request_id_task,
                        registration.generation,
                    )
                    .await;
                let _ = events.send(codex_question_cancelled_event(request_id_task, "cancelled"));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_question_cancel_response(method, "cancel")
                }));
            }
            QuestionWait::Timeout => {
                broker
                    .cancel_registration(
                        &session_id_task,
                        &request_id_task,
                        registration.generation,
                    )
                    .await;
                let _ = events.send(codex_question_cancelled_event(request_id_task, "timeout"));
                conn.send_value(json!({
                    "id": rpc_id,
                    "result": codex_question_cancel_response(method, "decline")
                }));
            }
        }
    });
    lock_or_recover(&ctx.question_tasks).push(handle);
}

async fn handle_frame(frame: Value, ctx: &ReaderCtx) {
    let method = frame
        .get("method")
        .and_then(|m| m.as_str())
        .map(String::from);
    let id = frame.get("id").cloned();
    match (method, id) {
        (Some(method), Some(id)) => {
            // Server -> client request. Question/elicitation requests go
            // through the shared QuestionBroker; every other reverse request
            // (approvals, ...) still gets JSON-RPC error -32601.
            if let Some(kind) = codex_question_method(&method) {
                let params = frame.get("params").cloned().unwrap_or(Value::Null);
                handle_codex_question(kind, id, params, ctx).await;
            } else {
                ctx.conn.send_value(json!({
                    "id": id,
                    "error": {"code": -32601, "message": format!("method not supported: {method}")}
                }));
            }
        }
        (Some(method), None) => {
            let params = frame.get("params").cloned().unwrap_or(Value::Null);
            let (events, terminal) = {
                let mut state = lock_or_recover(&ctx.state);
                let was_terminal = state.terminal;
                let events = parse_codex_notification(&method, &params, &mut state);
                let now_terminal = state.terminal;
                (events, !was_terminal && now_terminal)
            };
            for event in events {
                let _ = ctx.events.send(event);
            }
            if terminal {
                let mut saw = lock_or_recover(&ctx.saw_terminal);
                if !*saw {
                    *saw = true;
                    let _ = ctx.signals.send(TurnSignal::Terminal);
                }
            }
        }
        (None, Some(id)) => {
            let key = id_key(&id);
            let tx = lock_or_recover(&ctx.pending).remove(&key);
            if let Some(tx) = tx {
                if let Some(err) = frame.get("error").filter(|e| !e.is_null()) {
                    let message = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .map(String::from)
                        .unwrap_or_else(|| err.to_string());
                    let _ = tx.send(Err(message));
                } else {
                    let result = frame.get("result").cloned().unwrap_or(Value::Null);
                    let _ = tx.send(Ok(result));
                }
            }
        }
        (None, None) => {}
    }
}

fn spawn_reader(stdout: ChildStdout, ctx: ReaderCtx) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<Value>(trimmed) {
                        Ok(frame) => handle_frame(frame, &ctx).await,
                        Err(err) => {
                            tracing::warn!(error = %err, "codex: ignoring non-JSON stdout line");
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "codex: stdout read error");
                    break;
                }
            }
        }
        // EOF: fail every in-flight request so the turn does not hang.
        {
            let mut pending = lock_or_recover(&ctx.pending);
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("codex app-server exited".into()));
            }
        }
        let _ = ctx.signals.send(TurnSignal::Eof);
    })
}

fn spawn_writer(mut stdin: ChildStdin, mut rx: mpsc::UnboundedReceiver<String>) {
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if stdin.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if stdin.write_all(b"\n").await.is_err() {
                break;
            }
            if stdin.flush().await.is_err() {
                break;
            }
        }
    });
}

async fn finish_child(
    child: &mut tokio::process::Child,
    reader_handle: tokio::task::JoinHandle<()>,
) {
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
    reader_handle.abort();
}

/// Cancel pending question waiters and await their spawned tasks (bounded) so
/// their final `question.*` events are emitted before the turn returns.
async fn shutdown_questions(
    cancel: &CancellationToken,
    tasks: &Mutex<Vec<tokio::task::JoinHandle<()>>>,
) {
    cancel.cancel();
    let handles: Vec<_> = {
        let mut guard = lock_or_recover(tasks);
        guard.drain(..).collect()
    };
    if handles.is_empty() {
        return;
    }
    let joined = async {
        for handle in handles {
            let _ = handle.await;
        }
    };
    let _ = tokio::time::timeout(Duration::from_millis(500), joined).await;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

#[async_trait]
impl AgentAdapter for CodexAdapter {
    fn name(&self) -> &'static str {
        "codex"
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        let events = crate::adapter::EventSink::new(events);
        // What was typed, before the conversation before it and the
        // attachments' paths are put in front: a command is looked for here.
        let bare = prompt.trim().to_string();
        // The prompt's attachments are named to the agent by path, before the text.
        let prompt = crate::attachments::prompt_with_references(
            &crate::history::with_history(&prompt, &ctx.history),
            &ctx.attachments,
            false,
        );
        if self.command.is_empty() {
            let message = "codex app-server command is empty".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            return AdapterOutcome::failed(message);
        }
        let mut cmd = Command::new(&self.command[0]);
        cmd.args(&self.command[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(cwd) = &ctx.cwd {
            cmd.current_dir(cwd);
        }
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let message = format!(
                    "failed to spawn codex app-server {}: {err}",
                    self.command.join(" ")
                );
                emit_error(&events, &ctx.turn_id, &message);
                return AdapterOutcome::failed(message);
            }
        };
        let child_pid = child.id();
        ctx.register_child_named(child_pid, "codex");
        // Stdio was requested piped right before spawn; if a handle is somehow
        // missing, fail the turn instead of panicking the runner (L-13).
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
            let message = "codex app-server stdio was not piped".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            let _ = child.kill().await;
            ctx.unregister_child(child_pid);
            return AdapterOutcome::failed(message);
        };
        let stderr = child.stderr.take();

        if let Some(stderr) = stderr {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut line = String::new();
                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => tracing::debug!(
                            target: "berry_runner::codex",
                            "codex stderr: {}",
                            line.trim_end()
                        ),
                    }
                }
            });
        }

        let (writer_tx, writer_rx) = mpsc::unbounded_channel::<String>();
        spawn_writer(stdin, writer_rx);
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let conn = Arc::new(Connection {
            writer: writer_tx,
            pending: pending.clone(),
            next_id: AtomicU64::new(0),
        });
        let state = Arc::new(Mutex::new({
            let mut state = CodexTurnState::new(ctx.turn_id.clone());
            state.session_id = Some(ctx.session_id.clone());
            // H-12: seed the effective model so collaborationMode mapping works
            // even when thread/start does not echo it back.
            state.model = ctx.model.clone();
            state
        }));
        let (signal_tx, mut signal_rx) = mpsc::unbounded_channel::<TurnSignal>();
        // Child of the turn cancel token: cancelling it locally when the turn
        // ends wakes any question waiter still parked on the broker.
        let question_cancel = ctx.cancel.child_token();
        let question_tasks: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>> =
            Arc::new(Mutex::new(Vec::new()));
        let reader_ctx = ReaderCtx {
            conn: conn.clone(),
            events: events.clone(),
            state: state.clone(),
            pending: pending.clone(),
            signals: signal_tx,
            saw_terminal: Mutex::new(false),
            session_id: ctx.session_id.clone(),
            turn_id: ctx.turn_id.clone(),
            questions: ctx.questions.clone(),
            question_timeout: self.question_timeout,
            question_cancel: question_cancel.clone(),
            question_tasks: question_tasks.clone(),
        };
        let reader_handle = spawn_reader(stdout, reader_ctx);

        // 1. initialize -> response -> `initialized` notification
        let init_params = json!({
            "clientInfo": {
                "name": "berry-bot-codex-client",
                "title": "Berry Runner",
                "version": env!("CARGO_PKG_VERSION"),
            },
            "capabilities": {"experimentalApi": true}
        });
        let init_res = match tokio::time::timeout(
            self.request_timeout,
            conn.request("initialize", init_params),
        )
        .await
        {
            Ok(Ok(v)) => Ok(v),
            Ok(Err(e)) => Err(format!("initialize failed: {e}")),
            Err(_) => Err("initialize timed out".into()),
        };
        if let Err(message) = init_res {
            emit_error(&events, &ctx.turn_id, &message);
            shutdown_questions(&question_cancel, &question_tasks).await;
            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
            return AdapterOutcome::failed(message);
        }
        conn.notify("initialized", None);

        // 2. thread/start
        let cwd = ctx
            .cwd
            .as_ref()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| ".".to_string());
        if let Some(mode) = ctx.session_config.permission_mode.as_deref() {
            match crate::commands::codex_sandbox_for_permission_mode(mode) {
                Some(config) => tracing::info!(
                    session_id = %ctx.session_id,
                    permission_mode = mode,
                    sandbox = config.sandbox,
                    "session_config: codex sandbox mapped for thread/start"
                ),
                None => tracing::warn!(
                    session_id = %ctx.session_id,
                    permission_mode = mode,
                    "session_config: codex has no sandbox mapping for permissionMode; recorded only"
                ),
            }
        }
        let mut thread_params = crate::commands::codex_thread_start_params(
            &cwd,
            ctx.session_config.permission_mode.as_deref(),
        );
        if let Some(model) = ctx
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            thread_params["model"] = json!(model);
        }
        fn apply_thread_result(
            result: &Value,
            state: &Arc<Mutex<CodexTurnState>>,
        ) -> Option<String> {
            let thread_id = result
                .get("thread")
                .and_then(|t| get_str(t, &["id", "threadId", "thread_id"]))
                .or_else(|| get_str(result, &["threadId", "thread_id"]));
            if let Some(thread_id) = &thread_id {
                let mut st = lock_or_recover(state);
                st.thread_id = Some(thread_id.clone());
                if let Some(model) = get_str(result, &["model"]) {
                    st.model = Some(model);
                }
            }
            thread_id
        }
        let mut thread_id: Option<String> = None;
        // 2a. H-08 resume: `thread/resume {threadId, ...threadParams}` when a
        // native thread id was persisted; any failure falls back to
        // `thread/start` with a warning.
        if let Some(native) = ctx
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let mut resume_params = thread_params.clone();
            resume_params["threadId"] = json!(native);
            match tokio::time::timeout(
                self.request_timeout,
                conn.request("thread/resume", resume_params),
            )
            .await
            {
                Ok(Ok(result)) => {
                    thread_id =
                        apply_thread_result(&result, &state).or_else(|| Some(native.to_string()));
                    tracing::info!(
                        session_id = %ctx.session_id,
                        native_thread_id = ?thread_id,
                        "codex thread/resume resumed native thread"
                    );
                }
                Ok(Err(err)) => tracing::warn!(
                    session_id = %ctx.session_id,
                    native_thread_id = native,
                    error = %err,
                    "codex thread/resume failed; falling back to thread/start"
                ),
                Err(_) => tracing::warn!(
                    session_id = %ctx.session_id,
                    native_thread_id = native,
                    "codex thread/resume timed out; falling back to thread/start"
                ),
            }
        }
        if thread_id.is_none() {
            let thread_res = match tokio::time::timeout(
                self.request_timeout,
                conn.request("thread/start", thread_params),
            )
            .await
            {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => Err(format!("thread/start failed: {e}")),
                Err(_) => Err("thread/start timed out".into()),
            };
            match thread_res {
                Ok(result) => thread_id = apply_thread_result(&result, &state),
                Err(message) => {
                    emit_error(&events, &ctx.turn_id, &message);
                    shutdown_questions(&question_cancel, &question_tasks).await;
                    ctx.unregister_child(child_pid);
                    finish_child(&mut child, reader_handle).await;
                    return AdapterOutcome::failed(message);
                }
            }
        }
        let Some(thread_id) = thread_id else {
            let message = "thread/start returned no thread.id".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            shutdown_questions(&question_cancel, &question_tasks).await;
            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
            return AdapterOutcome::failed(message);
        };
        // H-08: subsequent events carry the native thread id.
        events.set_native_session_id(thread_id.clone());

        // 2b. Replay the runner-tracked goal (`hub.command.goal`) on the fresh
        // thread when the app-server supports `thread/goal/set`. Best effort:
        // a method-not-found / feature-disabled error is logged and the goal
        // stays tracked locally.
        if let Some(goal) = ctx.goal.as_ref() {
            match crate::commands::codex_goal_set_params(&thread_id, goal) {
                Some(goal_params) => {
                    match tokio::time::timeout(
                        self.request_timeout,
                        conn.request("thread/goal/set", goal_params),
                    )
                    .await
                    {
                        Ok(Ok(_)) => tracing::info!(
                            session_id = %ctx.session_id,
                            objective = %goal.objective,
                            status = ?goal.status,
                            "goal: codex thread/goal/set accepted"
                        ),
                        Ok(Err(err)) => tracing::warn!(
                            session_id = %ctx.session_id,
                            error = %err,
                            "goal: codex thread/goal/set failed; goal tracked locally only"
                        ),
                        Err(_) => tracing::warn!(
                            session_id = %ctx.session_id,
                            "goal: codex thread/goal/set timed out; goal tracked locally only"
                        ),
                    }
                }
                None => tracing::debug!(
                    session_id = %ctx.session_id,
                    status = ?goal.status,
                    "goal: tracked goal has no native codex mapping for this status"
                ),
            }
        }

        // 3. turn/start + wait for terminal notification (cancellable)
        let mut turn_params = json!({
            "threadId": thread_id,
            "cwd": cwd,
            "input": [{"type": "text", "text": prompt}],
        });
        if let Some(model) = ctx
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            turn_params["model"] = json!(model);
        }
        if let Some(effort) = ctx
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .filter(|e| !e.is_empty())
        {
            turn_params["effort"] = json!(effort);
        }
        if let Some(mode) = ctx.session_config.permission_mode.as_deref()
            && let Some(policy) = crate::commands::codex_turn_sandbox_policy(mode)
        {
            turn_params["sandboxPolicy"] = policy;
        }
        match crate::commands::codex_collaboration_mode(
            ctx.session_config.interaction_mode.as_deref(),
        ) {
            Ok(Some(mode)) => {
                let model = lock_or_recover(&state).model.clone();
                match model {
                    Some(model) => {
                        turn_params["collaborationMode"] =
                            crate::commands::codex_collaboration_mode_params(mode, &model);
                        tracing::info!(
                            session_id = %ctx.session_id,
                            collaboration_mode = mode,
                            model = %model,
                            "session_config: codex collaborationMode applied at turn/start"
                        );
                    }
                    None => tracing::warn!(
                        session_id = %ctx.session_id,
                        "session_config: interactionMode plan needs a resolved model; collaborationMode not applied"
                    ),
                }
            }
            Ok(None) => {}
            Err(reason) => tracing::warn!(
                session_id = %ctx.session_id,
                reason = %reason,
                "session_config: codex interactionMode not applied"
            ),
        }
        // `/compact` alone is Codex's own compaction of the thread, not a
        // prompt (as the old Web's Codex ran it): `thread/compact/start`, over
        // when it answers — `thread/compacted` has said what it came to.
        let compacting = bare == "/compact" && ctx.attachments.is_empty();
        let mut turn_fut = Box::pin(if compacting {
            conn.request("thread/compact/start", json!({ "threadId": thread_id }))
        } else {
            conn.request("turn/start", turn_params)
        });
        let mut turn_start_answered = false;
        let mut cancelled = false;
        let mut exit_error: Option<String> = None;
        loop {
            tokio::select! {
                biased;
                res = &mut turn_fut, if !turn_start_answered => {
                    turn_start_answered = true;
                    match res {
                        Ok(result) => {
                            {
                                let mut st = lock_or_recover(&state);
                                if st.native_turn_id.is_none()
                                    && let Some(turn_id) =
                                        turn_id_from_start_result(&result)
                                {
                                    st.native_turn_id = Some(turn_id);
                                }
                            }
                            if compacting {
                                lock_or_recover(&state).terminal = true;
                            }
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                        }
                        Err(err) => {
                            let message = if compacting {
                                format!("thread/compact/start failed: {err}")
                            } else {
                                format!("turn/start failed: {err}")
                            };
                            emit_error(&events, &ctx.turn_id, &message);
                            shutdown_questions(&question_cancel, &question_tasks).await;
                            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
                            return AdapterOutcome::failed(message);
                        }
                    }
                }
                signal = signal_rx.recv() => {
                    match signal {
                        Some(TurnSignal::Terminal) => {
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                        }
                        Some(TurnSignal::Eof) | None => {
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                            exit_error = Some(
                                "codex app-server exited before the turn completed".to_string()
                            );
                            break;
                        }
                    }
                }
                _ = ctx.cancel.cancelled(), if !cancelled => {
                    cancelled = true;
                    let (thread_id, mut turn_id) = {
                        let st = lock_or_recover(&state);
                        (st.thread_id.clone(), st.native_turn_id.clone())
                    };
                    if turn_id.is_none() && !turn_start_answered {
                        // Give a still-pending turn/start a brief chance to name
                        // the turn (and the `turn/started` notification a moment
                        // to arrive) before interrupting.
                        let deadline =
                            tokio::time::Instant::now() + Duration::from_millis(200);
                        while turn_id.is_none()
                            && tokio::time::Instant::now() < deadline
                        {
                            tokio::select! {
                                biased;
                                res = &mut turn_fut => {
                                    if let Ok(result) = res {
                                        turn_id = turn_id_from_start_result(&result);
                                    }
                                    break;
                                }
                                _ = tokio::time::sleep(Duration::from_millis(10)) => {
                                    turn_id = lock_or_recover(&state).native_turn_id.clone();
                                }
                            }
                        }
                        if turn_id.is_none() {
                            turn_id = lock_or_recover(&state).native_turn_id.clone();
                        }
                    }
                    if let (Some(thread_id), Some(turn_id)) = (thread_id, turn_id) {
                        let _ = tokio::time::timeout(
                            Duration::from_secs(1),
                            conn.request(
                                "turn/interrupt",
                                json!({"threadId": thread_id, "turnId": turn_id}),
                            ),
                        )
                        .await;
                    }
                    // Wait briefly for the interrupted turn/completed notification.
                    if !lock_or_recover(&state).terminal {
                        let _ = tokio::time::timeout(Duration::from_secs(1), async {
                            match signal_rx.recv().await {
                                Some(TurnSignal::Terminal)
                                | Some(TurnSignal::Eof)
                                | None => {}
                            }
                        })
                        .await;
                    }
                    break;
                }
            }
        }

        // Wake any question waiter still parked on the broker and let its task
        // emit the final question.* event before streams settle.
        shutdown_questions(&question_cancel, &question_tasks).await;

        // Settle any open streams (message first, then thinking), then
        // terminalize agent-side projections.
        let (flush_events, projection_events) = {
            let mut st = lock_or_recover(&state);
            let streams = flush_codex_streams(&mut st);
            let projections = flush_codex_turn(&mut st);
            (streams, projections)
        };
        for event in flush_events {
            let _ = events.send(event);
        }
        for event in projection_events {
            let _ = events.send(event);
        }

        let outcome = if cancelled {
            AdapterOutcome::cancelled(Some("cancelled".into()))
        } else if let Some(message) = exit_error {
            emit_error(&events, &ctx.turn_id, &message);
            AdapterOutcome::failed(message)
        } else {
            let outcome = {
                let st = lock_or_recover(&state);
                outcome_from_state(&st)
            };
            if outcome.outcome == "failed"
                && outcome.error.as_deref() == Some("codex turn ended without an outcome")
            {
                emit_error(&events, &ctx.turn_id, "codex turn ended without an outcome");
            }
            outcome
        };

        ctx.unregister_child(child_pid);
        finish_child(&mut child, reader_handle).await;
        outcome
    }
}
