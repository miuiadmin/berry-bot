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
pub mod launch;
pub mod parse;
mod transitions;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use berry_protocol::{
    BerryEventPayload, Channel, ErrorRecord, FileChange, PermissionOption, PermissionRequestRecord,
    PlanEntry, PlanRecord, QuestionRecord, StreamRef, ToolCallRecord, ToolKind, ToolStatus,
    UsageRecord,
};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

use crate::acp::{DEFAULT_QUESTION_TIMEOUT, QUESTION_TIMEOUT_ENV};
use crate::adapter::{AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext};
use crate::permission::{PermissionBroker, PermissionDecision};
use crate::question::{QuestionBroker, QuestionDecision};
use crate::util::lock_or_recover;

/// Default timeout for the `initialize` / `thread/start` handshake requests.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Default wait for a client's Codex approval decision.
pub const DEFAULT_PERMISSION_TIMEOUT: Duration = Duration::from_secs(300);
/// Env override for the Codex approval wait (ms, default 300000).
pub const PERMISSION_TIMEOUT_ENV: &str = "BERRY_RUNNER_PERMISSION_TIMEOUT_MS";

fn permission_timeout_from_env() -> Duration {
    std::env::var(PERMISSION_TIMEOUT_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_PERMISSION_TIMEOUT)
}

fn question_timeout_from_env() -> Duration {
    std::env::var(QUESTION_TIMEOUT_ENV)
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_QUESTION_TIMEOUT)
}

struct CodexLiveSteer {
    conn: Arc<turn::Connection>,
    thread_id: String,
    state: Arc<Mutex<CodexTurnState>>,
}

pub struct CodexAdapter {
    /// Full argv: `[executable, "app-server", extra args...]`.
    command: Vec<String>,
    request_timeout: Duration,
    question_timeout: Duration,
    permission_timeout: Duration,
    /// Berry 2.1 (`RC-P1` P1): live app-server connections indexed by session
    /// id for in-turn `turn/steer` without cancelling the active turn.
    live_steer: Arc<Mutex<HashMap<String, CodexLiveSteer>>>,
}

impl CodexAdapter {
    pub fn new(command: Vec<String>) -> Self {
        Self {
            command,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            question_timeout: question_timeout_from_env(),
            permission_timeout: permission_timeout_from_env(),
            live_steer: Arc::new(Mutex::new(HashMap::new())),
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

    /// Override the approval wait timeout (defaults to 300s or
    /// `BERRY_RUNNER_PERMISSION_TIMEOUT_MS`).
    pub fn with_permission_timeout(mut self, timeout: Duration) -> Self {
        self.permission_timeout = timeout;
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
    /// Running a bare `/compact`: wait for the compaction item/notification to
    /// mark the turn terminal instead of stopping at the RPC response.
    pub compacting: bool,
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

use crate::codex_parse::*;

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
    let message = message.into();
    let kind = crate::diag::classify_error_kind_v2(
        &message,
        code.as_deref(),
        None,
        code.as_deref(),
        Some("provider"),
    )
    .to_string();
    ErrorRecord {
        id: format!("err-{}", state.turn_id),
        kind,
        message,
        code: code.clone(),
        retryable,
        source: Some("codex".to_string()),
        model: state.model.clone(),
        native_code: code.clone(),
        native_origin: code,
        phase: Some("generating_text".into()),
        scope: Some("turn".into()),
        ..Default::default()
    }
}

fn codex_error_record(
    state: &CodexTurnState,
    params: &Value,
    error_obj: Option<&Value>,
    message: impl Into<String>,
    code: Option<String>,
    retryable: Option<bool>,
) -> ErrorRecord {
    let mut record = provider_error_record(state, message, code, retryable);
    let info = codex_error_raw_info(params, error_obj);
    record.http_status_code = codex_error_http_status(info);
    record.origin = codex_error_info(params, error_obj);
    record.additional_details = error_obj
        .and_then(|e| get_str(e, &["additionalDetails", "additional_details"]))
        .or_else(|| get_str(params, &["additionalDetails", "additional_details"]));
    record.misalignment = error_obj
        .and_then(|e| e.get("misalignment").cloned())
        .or_else(|| params.get("misalignment").cloned());
    record.will_retry = get_bool(params, &["willRetry", "will_retry"])
        .or_else(|| error_obj.and_then(|e| get_bool(e, &["willRetry", "will_retry"])));
    // Re-classify after the structured fields are known (http status,
    // codexErrorInfo variant, error code).
    record.kind = crate::diag::classify_error_kind_v2(
        &record.message,
        record.code.as_deref(),
        record.http_status_code,
        record.origin.as_deref(),
        Some("provider"),
    )
    .to_string();
    record.model = state.model.clone();
    record.native_code = record.code.clone();
    record.native_origin = record.origin.clone();
    record.phase = Some("generating_text".into());
    record.scope = Some("turn".into());
    record.native_info = info.cloned();
    record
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
    let phase = get_str(item, &["phase"]).or_else(|| get_str(params, &["phase"]));
    let mut event = make_event(
        state,
        BerryEventPayload::MessageSettled {
            stream: stream_ref.clone(),
            item_id: Some(stream_ref.stream_id),
            final_text,
            supersedes_stream_id: None,
        },
        Some(&item_id),
    );
    if let Some(phase) = phase {
        event = event.with_phase(phase);
    }
    vec![event]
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
    record.process_id = get_str(item, &["processId", "process_id"]);
    record.source = get_str(item, &["source"]);
    record.command_actions = item
        .get("commandActions")
        .or_else(|| item.get("command_actions"))
        .cloned();
    record.plugin_id = get_str(item, &["pluginId", "plugin_id"]);
    record.script_path = get_str(item, &["scriptPath", "script_path"]);
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]);
    record.environment_id = get_str(item, &["environmentId", "environment_id"]);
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
    record.output_offset = Some(output.chars().count() as u64);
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
    record.process_id = get_str(item, &["processId", "process_id"]).or(record.process_id);
    record.source = get_str(item, &["source"]).or(record.source);
    record.command_actions = item
        .get("commandActions")
        .or_else(|| item.get("command_actions"))
        .cloned()
        .or(record.command_actions);
    record.duration_ms = get_i64(item, &["durationMs", "duration_ms"]);
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]).or(record.started_at);
    record.completed_at = get_i64(item, &["completedAtMs", "completed_at_ms"]);
    record.status_detail = status.clone();
    let status_lower = status
        .as_deref()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let failed = error.is_some()
        || exit_code.is_some_and(|c| c != 0)
        || status.as_deref().is_some_and(is_failed_status);
    record.status = match status_lower.as_str() {
        "declined" | "cancelled" | "canceled" => ToolStatus::Cancelled,
        "interrupted" => ToolStatus::Interrupted,
        _ if failed => ToolStatus::Failed,
        _ => ToolStatus::Completed,
    };
    let failed = matches!(
        record.status,
        ToolStatus::Failed | ToolStatus::Cancelled | ToolStatus::Interrupted
    );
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
        move_path: get_str(entry, &["move_path", "movePath"]).or_else(|| {
            obj.get("kind")
                .and_then(|kind| get_str(kind, &["move_path", "movePath"]))
        }),
        kind: get_str(entry, &["kind", "type"]),
        apply_status: get_str(entry, &["status", "applyStatus"]),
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
            ..Default::default()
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
        move_path: get_str(value, &["move_path", "movePath"]).or_else(|| {
            obj.get("kind")
                .and_then(|kind| get_str(kind, &["move_path", "movePath"]))
        }),
        kind: get_str(value, &["kind", "type"]),
        apply_status: get_str(value, &["status", "applyStatus"]),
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
            ..Default::default()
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
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]);
    record.environment_id = get_str(item, &["environmentId", "environment_id"]);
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
    record.status_detail = status.clone();
    record.completed_at = get_i64(item, &["completedAtMs", "completed_at_ms"]);
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]).or(record.started_at);
    record.duration_ms = get_i64(item, &["durationMs", "duration_ms"]);
    if let Some(changes) = record.changes.as_mut() {
        for change in changes.iter_mut() {
            if change.apply_status.is_none() {
                change.apply_status = status.clone();
            }
        }
    }
    let error = extract_error_text(item.get("error"));
    let success = get_bool(item, &["success", "ok", "applied"]);
    let status_lower = status
        .as_deref()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    let failed = success == Some(false)
        || error.is_some()
        || status.as_deref().is_some_and(is_failed_status);
    record.status = match status_lower.as_str() {
        "declined" => ToolStatus::Cancelled,
        "interrupted" => ToolStatus::Interrupted,
        _ if failed => ToolStatus::Failed,
        _ => ToolStatus::Completed,
    };
    let failed = matches!(
        record.status,
        ToolStatus::Failed | ToolStatus::Cancelled | ToolStatus::Interrupted
    );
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
    record.server = server;
    record.environment_id = get_str(item, &["environmentId", "environment_id"]);
    record.plugin_id = get_str(item, &["pluginId", "plugin_id"]);
    record.read_only_hint = get_bool(item, &["readOnlyHint", "read_only_hint"]);
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]);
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
    record.status_detail = status.clone();
    record.environment_id =
        get_str(item, &["environmentId", "environment_id"]).or(record.environment_id);
    record.duration_ms = get_i64(item, &["durationMs", "duration_ms"]);
    record.started_at = get_i64(item, &["startedAtMs", "started_at_ms"]).or(record.started_at);
    record.completed_at = get_i64(item, &["completedAtMs", "completed_at_ms"]);
    let own_error = extract_error_text(item.get("error").filter(|v| !v.is_null())).or_else(|| {
        item.get("error")
            .and_then(|err| get_str(err, &["message", "reason"]))
    });
    let result = item.get("result");
    let (mut failed, mut error, output, structured) = if let Some(err) = own_error {
        (true, Some(err.clone()), Some(Value::String(err)), None)
    } else if let Some(result) = result {
        if let Some(err) = result.get("Err") {
            let text = extract_error_text(Some(err)).unwrap_or_else(|| err.to_string());
            (true, Some(text.clone()), Some(Value::String(text)), None)
        } else if let Some(ok) = result.get("Ok") {
            let structured = ok.get("structuredContent").cloned();
            let is_error = ok.get("isError").and_then(Value::as_bool).unwrap_or(false)
                || ok
                    .get("_meta")
                    .and_then(|m| m.get("isError"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            (is_error, None, Some(ok.clone()), structured)
        } else {
            let structured = result.get("structuredContent").cloned();
            let is_error = result
                .get("isError")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            (is_error, None, Some(result.clone()), structured)
        }
    } else {
        (false, None, None, None)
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
    let status_lower = status
        .as_deref()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    record.status = match status_lower.as_str() {
        "declined" | "cancelled" | "canceled" => ToolStatus::Cancelled,
        "interrupted" => ToolStatus::Interrupted,
        _ if failed => ToolStatus::Failed,
        _ => ToolStatus::Completed,
    };
    record.output = output;
    record.structured_output = structured;
    record.error = error;
    state.tools.insert(item_id.to_string(), record.clone());
    let payload = if failed {
        BerryEventPayload::ToolFailed { tool: record }
    } else {
        BerryEventPayload::ToolCompleted { tool: record }
    };
    vec![make_event(state, payload, Some(item_id))]
}

mod notifications;
mod requests;
mod runtime;
mod turn;
use notifications::*;
use requests::*;
pub use requests::*;
use turn::*;
pub use turn::*;

#[cfg(test)]
mod mcp_config_tests {
    use super::runtime::{mcp_bridge_config_args, toml_basic_string, toml_string};

    #[test]
    fn the_berry_bridge_rides_as_codex_config_overrides() {
        let args = mcp_bridge_config_args("/work/proj", "sess-9", None, None);
        // Pairs of `-c` and a `mcp_servers.berry.*` override.
        assert_eq!(args.len() % 2, 0, "{args:?}");
        for pair in args.chunks(2) {
            assert_eq!(pair[0], "-c");
            assert!(pair[1].starts_with("mcp_servers.berry."), "{}", pair[1]);
        }
        let joined = args.join(" ");
        assert!(joined.contains("mcp_servers.berry.command=\""), "{joined}");
        assert!(joined.contains("'mcp-bridge'"), "{joined}");
        assert!(joined.contains("'--cwd'"), "{joined}");
        assert!(joined.contains("'/work/proj'"), "{joined}");
        assert!(joined.contains("'--session'"), "{joined}");
        assert!(joined.contains("'sess-9'"), "{joined}");
        assert!(
            joined.contains("tools.skill_lookup.approval_mode=\"auto\""),
            "{joined}"
        );
        assert!(
            joined.contains("tools.display_image.approval_mode=\"approve\""),
            "{joined}"
        );
        assert!(
            joined.contains("tools.inspect_peer.approval_mode=\"approve\""),
            "{joined}"
        );
        assert!(
            joined.contains("tools.ping_peer.approval_mode=\"approve\""),
            "{joined}"
        );
        assert!(
            joined.contains("tools.spawn_peer.approval_mode=\"approve\""),
            "{joined}"
        );
        // No session token: change_title is Claude's, not advertised here.
        assert!(!joined.contains("change_title"), "{joined}");
    }

    #[test]
    fn a_bot_home_chat_on_codex_gets_the_bot_tools() {
        let bot = berry_protocol::BotLaunch {
            id: "bot-7".to_string(),
            name: "Ledger Bot".to_string(),
            tool_token: "b0t-t0k3n".to_string(),
        };
        let args = mcp_bridge_config_args("/work/proj", "sess-9", None, Some(&bot));
        let joined = args.join(" ");
        // P1 A-07 (S-10): secret tool token MUST NEVER appear on CLI argv.
        assert!(
            !joined.contains("b0t-t0k3n"),
            "token leaked into argv: {joined}"
        );
        // The bridge is told it serves a bot's home chat.
        assert!(joined.contains("'--bot'"), "{joined}");
        assert!(joined.contains("'bot-7'"), "{joined}");
        // Bot ledger/schedules and the peer tools are pre-approved here.
        assert!(
            joined.contains("tools.bot_item.approval_mode=\"auto\""),
            "{joined}"
        );
        assert!(
            joined.contains("tools.bot_task.approval_mode=\"auto\""),
            "{joined}"
        );
        assert!(
            joined.contains("tools.answer_peer.approval_mode=\"auto\""),
            "{joined}"
        );
        assert!(
            joined.contains("tools.spawn_peer.approval_mode=\"auto\""),
            "{joined}"
        );
    }

    #[test]
    fn toml_strings_escape_only_when_they_must() {
        assert_eq!(toml_string("plain"), "'plain'");
        assert_eq!(toml_string("/a/b"), "'/a/b'");
        // A single quote cannot live in a literal string: basic string.
        assert_eq!(toml_string("it's"), "\"it's\"");
        assert_eq!(toml_basic_string("a\\b\"c"), "\"a\\\\b\\\"c\"");
        assert_eq!(toml_basic_string("line\n"), "\"line\\n\"");
    }
}
