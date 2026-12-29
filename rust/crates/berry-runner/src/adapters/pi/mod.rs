//! Pi agent adapter: Pi RPC JSONL protocol over stdin/stdout.
//!
//! The wire protocol matches the legacy Berry Pi launcher
//! (`cli/src/pi/runPi.ts`, `piTransport.ts`, `loop.ts`, `piEventConverter.ts`):
//!
//! 1. spawn `<bin> --mode rpc [extra args...]` (cwd via process, session resume
//!    via an explicit `--session <id>` in the spec);
//! 2. send `{type:"get_state"}` first (startup health/identity check) and wait
//!    for its `{type:"response", command:"get_state", success:true, data}`;
//! 3. send `{id, type:"prompt", message}`; Pi streams flat JSON objects with a
//!    `type` field (`message_update`, `tool_execution_*`, `turn_end`,
//!    `agent_end`, `compaction_*`, ...);
//! 4. cancel (`ctx.cancel`) sends `{id, type:"abort"}` and waits briefly for
//!    the cancelled terminal; the child is always killed at turn end.
//!
//! Pi commands and events are plain JSON lines (no JSON-RPC `method`/`jsonrpc`
//! envelope). Responses correlate by the stringified `id` echoed by Pi.
//!
//! Parsing lives in the pure function [`parse_pi_event`] so fixture tests can
//! exercise concrete event shapes without a Pi binary.
pub mod extension;

use std::collections::{BTreeMap, HashMap};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use berry_protocol::{
    BerryEventPayload, ErrorRecord, PlanEntry, PlanRecord, StreamRef, ToolCallRecord, ToolKind,
    ToolStatus, UsageRecord,
};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot};

use crate::adapter::{AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext};
use crate::util::lock_or_recover;

/// Default timeout for the `get_state` handshake.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound on waiting for a response to the `abort` request.
pub const DEFAULT_ABORT_TIMEOUT: Duration = Duration::from_secs(2);
/// How long to wait for Pi's cancelled terminal after `abort` is sent.
const ABORT_SETTLE_GRACE: Duration = Duration::from_secs(1);

pub struct PiAdapter {
    /// Full argv: `[executable, "--mode", "rpc", extra args...]`.
    command: Vec<String>,
    request_timeout: Duration,
    abort_timeout: Duration,
}

/// Pick the default Pi binary (precedence `BERRY_PI_PATH` > `BERRY_PI_COMMAND`
/// > `pi`, the legacy default from `getAgentLaunchCommand('pi')`).
pub fn resolve_pi_binary(path: Option<String>, command: Option<String>) -> String {
    path.filter(|v| !v.trim().is_empty())
        .or_else(|| command.filter(|v| !v.trim().is_empty()))
        .unwrap_or_else(|| "pi".to_string())
}

impl PiAdapter {
    /// Construct from a full argv (e.g. `PiAdapter::default_command()`).
    pub fn new(command: Vec<String>) -> Self {
        Self {
            command,
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            abort_timeout: DEFAULT_ABORT_TIMEOUT,
        }
    }

    /// Default command: `$BERRY_PI_PATH` / `$BERRY_PI_COMMAND` (default `pi`)
    /// followed by `--mode rpc` (the legacy Pi RPC launch args).
    pub fn default_command() -> Vec<String> {
        let bin = resolve_pi_binary(
            std::env::var("BERRY_PI_PATH").ok(),
            std::env::var("BERRY_PI_COMMAND").ok(),
        );
        vec![bin, "--mode".to_string(), "rpc".to_string()]
    }

    /// Parse a pi agent spec:
    /// - `pi` — default binary (`BERRY_PI_PATH` / `BERRY_PI_COMMAND` / `pi`)
    ///   with `--mode rpc`
    /// - `pi:<cmd> [args...]` — `<cmd> --mode rpc [args...]` (an explicit
    ///   `--mode` in the args is not duplicated)
    /// - `pi [args...]` — default binary + extra args (still appends
    ///   `--mode rpc` unless `--mode` is supplied)
    pub fn from_spec(spec: &str) -> Result<Self, String> {
        let spec = spec.trim();
        if spec == "pi" {
            return Ok(Self::new(Self::default_command()));
        }
        if let Some(rest) = spec.strip_prefix("pi:") {
            let parts: Vec<String> = rest.split_whitespace().map(String::from).collect();
            if parts.is_empty() {
                return Err("pi spec is missing a command after prefix".into());
            }
            let mut command = vec![parts[0].clone()];
            if !parts[1..].iter().any(|arg| arg == "--mode") {
                command.push("--mode".to_string());
                command.push("rpc".to_string());
            }
            command.extend(parts[1..].iter().cloned());
            return Ok(Self::new(command));
        }
        if let Some(rest) = spec.strip_prefix("pi ") {
            let extra: Vec<String> = rest.split_whitespace().map(String::from).collect();
            let bin = resolve_pi_binary(
                std::env::var("BERRY_PI_PATH").ok(),
                std::env::var("BERRY_PI_COMMAND").ok(),
            );
            let mut command = vec![bin];
            if !extra.iter().any(|arg| arg == "--mode") {
                command.push("--mode".to_string());
                command.push("rpc".to_string());
            }
            command.extend(extra);
            return Ok(Self::new(command));
        }
        Err(format!("unknown pi spec: {spec}"))
    }

    pub fn command(&self) -> &[String] {
        &self.command
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    pub fn with_abort_timeout(mut self, timeout: Duration) -> Self {
        self.abort_timeout = timeout;
        self
    }
}

// ---------------------------------------------------------------------------
// Tool name mapping
// ---------------------------------------------------------------------------

/// Map a Pi tool name to the canonical `ToolKind`:
/// bash→execute, read→read, edit/write→edit, grep/find/ls→search,
/// fetch/web→fetch, anything else→other.
pub fn map_pi_tool_kind(name: &str) -> ToolKind {
    let lower = name.to_ascii_lowercase();
    let base = lower
        .rsplit(['.', '/', ':'])
        .next()
        .unwrap_or(lower.as_str());
    match base {
        "bash" | "shell" | "sh" | "exec" | "execute" | "run" | "terminal" | "cmd" => {
            ToolKind::Execute
        }
        "read" | "read_file" | "readfile" | "view" => ToolKind::Read,
        "edit" | "write" | "edit_file" | "write_file" | "writefile" | "multiedit"
        | "str_replace" | "patch" | "apply_patch" => ToolKind::Edit,
        "grep" | "find" | "ls" | "glob" | "search" | "list" | "rg" => ToolKind::Search,
        "fetch" | "web" | "web_fetch" | "webfetch" | "web_search" | "websearch" | "http" => {
            ToolKind::Fetch
        }
        _ => {
            if base.starts_with("web") {
                ToolKind::Fetch
            } else if base.contains("bash") || base.contains("exec") {
                ToolKind::Execute
            } else if base.contains("search") || base.contains("grep") || base.contains("find") {
                ToolKind::Search
            } else if base.starts_with("read") {
                ToolKind::Read
            } else if base.starts_with("edit") || base.starts_with("write") {
                ToolKind::Edit
            } else {
                ToolKind::Other
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Stream / turn state
// ---------------------------------------------------------------------------

/// One streaming content block segment (text or thinking).
#[derive(Debug, Clone, Default)]
pub struct PiStream {
    pub stream_id: String,
    pub text: String,
    pub settled: bool,
}

/// Dedupe key for the last emitted usage (message_end + turn_end repeat it).
pub type PiUsageKey = (i64, i64, Option<i64>, Option<i64>, Option<i64>);

/// Mutable per-turn parse state for Pi RPC events.
#[derive(Debug, Default)]
pub struct PiTurnState {
    /// Runner turn id (used to derive stream/item ids).
    pub turn_id: String,
    /// Assistant message sequence within this prompt (starts at 1 after the
    /// first message_start / lazy start).
    pub message_seq: u32,
    pub message_active: bool,
    pub text_streams: BTreeMap<u32, PiStream>,
    pub thinking_streams: BTreeMap<u32, PiStream>,
    pub tools: HashMap<String, ToolCallRecord>,
    pub tool_order: Vec<String>,
    pub compaction_count: u32,
    pub compaction_active: bool,
    pub compaction_id: Option<String>,
    pub error_emitted: bool,
    pub outcome: Option<String>,
    pub stop_reason: Option<String>,
    pub error: Option<String>,
    pub terminal: bool,
    pub model: Option<String>,
    /// Dedupe key for the last emitted usage (message_end + turn_end repeat it).
    pub last_usage: Option<PiUsageKey>,
    /// Runner session id (goal tool fallback / subagent records).
    pub session_id: Option<String>,
    pub goal: crate::goal::GoalState,
    pub subagents: crate::subagent::SubagentState,
    pub workflow: crate::workflow::WorkflowState,
    pub background: crate::background::BackgroundState,
    pub diag: crate::diag::DiagState,
}

impl PiTurnState {
    pub fn new(turn_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            ..Default::default()
        }
    }
}

// ---------------------------------------------------------------------------
// Small JSON helpers
// ---------------------------------------------------------------------------

fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn non_empty_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    str_at(v, key).filter(|s| !s.trim().is_empty())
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

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

fn ensure_message(state: &mut PiTurnState) {
    if !state.message_active {
        state.message_seq += 1;
        state.text_streams.clear();
        state.thinking_streams.clear();
        state.message_active = true;
    }
}

fn stream_id(state: &PiTurnState, thinking: bool, index: u32) -> String {
    format!(
        "pi-{}-m{}-{}-{}",
        state.turn_id,
        state.message_seq.max(1),
        if thinking { "thinking" } else { "text" },
        index
    )
}

fn push_pi_delta(
    state: &mut PiTurnState,
    thinking: bool,
    index: u32,
    delta: &str,
) -> Vec<AdapterEvent> {
    if delta.is_empty() {
        return vec![];
    }
    let id = stream_id(state, thinking, index);
    let streams = if thinking {
        &mut state.thinking_streams
    } else {
        &mut state.text_streams
    };
    let stream = streams.entry(index).or_insert_with(|| PiStream {
        stream_id: id.clone(),
        ..Default::default()
    });
    if stream.settled {
        return vec![];
    }
    // Offsets are Unicode scalar counts (protocol + client-core contract).
    let offset = stream.text.chars().count() as u64;
    stream.text.push_str(delta);
    let payload = if thinking {
        BerryEventPayload::ThinkingDelta {
            stream: StreamRef::reasoning(stream.stream_id.clone()),
            offset,
            delta: delta.to_string(),
            revision: Some(1),
        }
    } else {
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text(stream.stream_id.clone()),
            offset,
            delta: delta.to_string(),
            revision: Some(1),
        }
    };
    vec![AdapterEvent::new(payload).with_item(stream.stream_id.clone())]
}

/// Settle any still-open message/thinking streams (messages first, thinking
/// second) with their accumulated text. Idempotent: already-settled streams
/// are skipped, so repeated boundaries never duplicate `*.settled`.
pub fn flush_pi_streams(state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    for stream in state.text_streams.values_mut() {
        if stream.settled || stream.text.is_empty() {
            continue;
        }
        stream.settled = true;
        out.push(
            AdapterEvent::new(BerryEventPayload::MessageSettled {
                stream: StreamRef::text(stream.stream_id.clone()),
                item_id: Some(stream.stream_id.clone()),
                final_text: stream.text.clone(),
                supersedes_stream_id: None,
            })
            .with_item(stream.stream_id.clone()),
        );
    }
    for stream in state.thinking_streams.values_mut() {
        if stream.settled || stream.text.is_empty() {
            continue;
        }
        stream.settled = true;
        out.push(
            AdapterEvent::new(BerryEventPayload::ThinkingSettled {
                stream: StreamRef::reasoning(stream.stream_id.clone()),
                item_id: Some(stream.stream_id.clone()),
                final_text: stream.text.clone(),
                supersedes_stream_id: None,
            })
            .with_item(stream.stream_id.clone()),
        );
    }
    out
}

/// Extract `(contentIndex, thinking?, text)` blocks from a Pi assistant
/// message's `content` array.
fn content_blocks(message: &Value) -> Vec<(u32, bool, String)> {
    let mut blocks = Vec::new();
    let Some(arr) = message.get("content").and_then(|v| v.as_array()) else {
        return blocks;
    };
    for (index, block) in arr.iter().enumerate() {
        let idx = index as u32;
        let block_type = block
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        match block_type {
            "text" => {
                if let Some(text) = block
                    .get("text")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    blocks.push((idx, false, text.to_string()));
                }
            }
            "thinking" | "reasoning" => {
                let text = block
                    .get("thinking")
                    .and_then(|v| v.as_str())
                    .or_else(|| block.get("text").and_then(|v| v.as_str()))
                    .or_else(|| block.get("reasoning").and_then(|v| v.as_str()))
                    .filter(|s| !s.is_empty());
                if let Some(text) = text {
                    blocks.push((idx, true, text.to_string()));
                }
            }
            _ => {}
        }
    }
    blocks
}

/// Fallback for `message_update` / `message_end` carrying `message.content`
/// blocks instead of deltas: emit only the not-yet-streamed suffix per block
/// so streamed deltas are never duplicated.
fn reconcile_pi_content(message: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    if !message.is_object() {
        return vec![];
    }
    let role = message.get("role").and_then(|v| v.as_str());
    if role != Some("assistant") {
        return vec![];
    }
    let blocks = content_blocks(message);
    if blocks.is_empty() {
        return vec![];
    }
    ensure_message(state);
    let mut out = Vec::new();
    for (index, thinking, full) in blocks {
        let existing = if thinking {
            state
                .thinking_streams
                .get(&index)
                .map(|s| s.text.clone())
                .unwrap_or_default()
        } else {
            state
                .text_streams
                .get(&index)
                .map(|s| s.text.clone())
                .unwrap_or_default()
        };
        if existing.is_empty() {
            out.extend(push_pi_delta(state, thinking, index, &full));
        } else if full.starts_with(&existing) && full.len() > existing.len() {
            out.extend(push_pi_delta(
                state,
                thinking,
                index,
                &full[existing.len()..],
            ));
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Usage / errors
// ---------------------------------------------------------------------------

fn parse_pi_usage(usage: &Value, model: Option<&str>) -> Option<UsageRecord> {
    if !usage.is_object() {
        return None;
    }
    let input_tokens = get_i64(usage, &["input", "inputTokens", "input_tokens"]).unwrap_or(0);
    let output_tokens = get_i64(usage, &["output", "outputTokens", "output_tokens"]).unwrap_or(0);
    let total_tokens = get_i64(usage, &["totalTokens", "total_tokens", "total"])
        .unwrap_or(input_tokens + output_tokens);
    // Legacy `hasMeaningfulUsage`: all-zero error/aborted usage is skipped.
    if total_tokens <= 0 {
        return None;
    }
    let cache_read_tokens = get_i64(
        usage,
        &[
            "cacheRead",
            "cache_read",
            "cacheReadTokens",
            "cache_read_tokens",
        ],
    );
    let cache_creation_tokens = get_i64(
        usage,
        &[
            "cacheWrite",
            "cache_write",
            "cacheWriteTokens",
            "cache_creation_tokens",
        ],
    );
    let thought_tokens = get_i64(
        usage,
        &[
            "thoughtTokens",
            "thought_tokens",
            "reasoningTokens",
            "reasoning_tokens",
        ],
    );
    let context_tokens =
        get_i64(usage, &["contextTokens", "context_tokens"]).or(Some(total_tokens));
    let context_window = get_i64(usage, &["contextWindow", "context_window"]);
    Some(UsageRecord {
        input_tokens,
        output_tokens,
        total_tokens: Some(total_tokens),
        thought_tokens,
        cache_read_tokens,
        cache_creation_tokens,
        context_tokens,
        context_window,
        model: model.map(String::from),
        ..Default::default()
    })
}

fn push_pi_usage(usage_value: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let Some(usage) = parse_pi_usage(usage_value, state.model.as_deref()) else {
        return vec![];
    };
    let key = (
        usage.input_tokens,
        usage.output_tokens,
        usage.total_tokens,
        usage.cache_read_tokens,
        usage.cache_creation_tokens,
    );
    if state.last_usage.as_ref() == Some(&key) {
        return vec![];
    }
    state.last_usage = Some(key);
    vec![AdapterEvent::new(BerryEventPayload::UsageUpdated { usage })]
}

fn push_pi_usage_from_message(message: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let Some(usage) = message.get("usage") else {
        return vec![];
    };
    push_pi_usage(usage, state)
}

fn extract_error_message(v: &Value) -> Option<String> {
    for key in [
        "message",
        "errorMessage",
        "error_message",
        "reason",
        "detail",
    ] {
        if let Some(s) = v
            .get(key)
            .and_then(|x| x.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return Some(s.to_string());
        }
    }
    if let Some(err) = v.get("error") {
        if let Some(s) = err.as_str().filter(|s| !s.trim().is_empty()) {
            return Some(s.to_string());
        }
        if let Some(s) = err
            .get("message")
            .and_then(|x| x.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return Some(s.to_string());
        }
        if err.is_object() && !err.as_object().is_some_and(|m| m.is_empty()) {
            return Some(err.to_string());
        }
    }
    None
}

fn fail_pi_turn(state: &mut PiTurnState, message: &str) -> Vec<AdapterEvent> {
    state.outcome = Some("failed".into());
    state.stop_reason = Some("error".into());
    state.error = Some(message.to_string());
    state.terminal = true;
    if state.error_emitted {
        return vec![];
    }
    state.error_emitted = true;
    vec![AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: ErrorRecord {
            id: format!("err-{}", state.turn_id),
            kind: "provider_error".into(),
            message: message.to_string(),
            retryable: Some(false),
            ..Default::default()
        },
    })]
}

/// Apply a Pi assistant/turn message's `stopReason` + `errorMessage`.
fn push_pi_message_outcome(message: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let stop = message
        .get("stopReason")
        .or_else(|| message.get("stop_reason"))
        .and_then(|v| v.as_str());
    match stop {
        Some("error") => {
            let err = message
                .get("errorMessage")
                .or_else(|| message.get("error_message"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("Pi agent error");
            fail_pi_turn(state, err)
        }
        // `aborted` is user-initiated (web/prompt abort): never an error.
        Some("aborted") => {
            if state.outcome.is_none() {
                state.outcome = Some("cancelled".into());
            }
            state.stop_reason = Some("aborted".into());
            vec![]
        }
        Some(other) if !other.is_empty() => {
            state.stop_reason = Some(other.to_string());
            vec![]
        }
        _ => vec![],
    }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

fn tool_call_id(event: &Value) -> Option<String> {
    get_str(event, &["toolCallId", "tool_call_id"])
}

fn tool_name(event: &Value) -> Option<String> {
    get_str(event, &["toolName", "tool_name"])
}

fn base_tool_record(call_id: &str, name: &str, input: Option<Value>) -> ToolCallRecord {
    ToolCallRecord {
        call_id: call_id.to_string(),
        native_call_id: Some(call_id.to_string()),
        name: Some(name.to_string()),
        native_name: Some(name.to_string()),
        kind: map_pi_tool_kind(name),
        status: ToolStatus::InProgress,
        input,
        ..Default::default()
    }
}

fn normalize_pi_tool_result(result: &Value) -> Value {
    // Legacy `splitPiToolResult`: structured `{content: [{type:"text",...}]}`
    // becomes the joined text; everything else passes through verbatim.
    let Some(content) = result.get("content").and_then(|v| v.as_array()) else {
        return result.clone();
    };
    let text: Vec<&str> = content
        .iter()
        .filter_map(|block| {
            if block.get("type").and_then(|v| v.as_str()) == Some("text") {
                block.get("text").and_then(|v| v.as_str())
            } else {
                None
            }
        })
        .collect();
    Value::String(text.join("\n"))
}

fn extract_pi_exit_code(result: &Value) -> Option<i64> {
    get_i64(result, &["exitCode", "exit_code"]).or_else(|| {
        result
            .get("details")
            .and_then(|details| get_i64(details, &["exitCode", "exit_code"]))
    })
}

fn handle_tool_start(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let (Some(call_id), Some(name)) = (tool_call_id(event), tool_name(event)) else {
        return vec![];
    };
    let input = event.get("args").filter(|v| !v.is_null()).cloned();
    let tool = base_tool_record(&call_id, &name, input.clone());
    state.tools.insert(call_id.clone(), tool.clone());
    if !state.tool_order.contains(&call_id) {
        state.tool_order.push(call_id.clone());
    }
    let mut out = vec![
        AdapterEvent::new(BerryEventPayload::ToolStarted { tool: tool.clone() })
            .with_item(call_id.clone()),
    ];
    let now = crate::turn::now_ms();
    if crate::workflow::is_workflow_tool_name(&name) {
        let turn_id = state.turn_id.clone();
        let session_id = state.session_id.clone().unwrap_or_default();
        let wf_events =
            state
                .workflow
                .on_tool_start(&call_id, &name, input.as_ref(), &turn_id, now);
        out.extend(state.subagents.project_workflow_events(
            &wf_events,
            "pi",
            &turn_id,
            &session_id,
        ));
        out.extend(wf_events);
    }
    if crate::subagent::is_subagent_tool_name(&name) {
        let turn_id = state.turn_id.clone();
        let session_id = state.session_id.clone().unwrap_or_default();
        out.extend(state.subagents.on_tool_start(
            &call_id,
            &name,
            input.as_ref(),
            &turn_id,
            &session_id,
            "pi",
            state.model.as_deref(),
            None,
            now,
        ));
    }
    if let Some(input) = input.as_ref()
        && input
            .get("run_in_background")
            .or_else(|| input.get("background"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        out.extend(
            state
                .background
                .on_background_tool_start(&call_id, &name, input, &tool, now),
        );
        let _ = &state.background;
    }
    out
}

fn handle_tool_update(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let Some(call_id) = tool_call_id(event) else {
        return vec![];
    };
    let stored = state.tools.get(&call_id).cloned();
    // Malformed update: no toolName on the event and no prior start to take
    // it from.
    let Some(name) = tool_name(event).or_else(|| stored.as_ref().and_then(|t| t.name.clone()))
    else {
        return vec![];
    };
    let mut tool = stored.unwrap_or_else(|| base_tool_record(&call_id, &name, None));
    tool.name = Some(name.clone());
    tool.native_name = Some(name.clone());
    tool.kind = map_pi_tool_kind(&name);
    if let Some(args) = event.get("args").filter(|v| !v.is_null()) {
        tool.input = Some(args.clone());
    }
    if let Some(partial) = event
        .get("partialResult")
        .or_else(|| event.get("partial_result"))
    {
        tool.progress = if partial.is_null() {
            None
        } else {
            Some(partial.clone())
        };
    }
    tool.status = ToolStatus::InProgress;
    if !state.tool_order.contains(&call_id) {
        state.tool_order.push(call_id.clone());
    }
    state.tools.insert(call_id.clone(), tool.clone());
    vec![AdapterEvent::new(BerryEventPayload::ToolUpdated { tool }).with_item(call_id)]
}

fn handle_tool_end(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let Some(call_id) = tool_call_id(event) else {
        return vec![];
    };
    let stored = state.tools.get(&call_id).cloned();
    // Malformed end: no toolName on the event and no prior start to take it
    // from.
    let Some(name) = tool_name(event).or_else(|| stored.as_ref().and_then(|t| t.name.clone()))
    else {
        return vec![];
    };
    let mut tool = stored.unwrap_or_else(|| base_tool_record(&call_id, &name, None));
    tool.name = Some(name.clone());
    tool.native_name = Some(name.clone());
    tool.kind = map_pi_tool_kind(&name);
    if let Some(args) = event.get("args").filter(|v| !v.is_null()) {
        tool.input = Some(args.clone());
    }
    let result = event.get("result").cloned().unwrap_or(Value::Null);
    let is_error = get_bool(event, &["isError", "is_error"]).unwrap_or(false);
    let normalized = normalize_pi_tool_result(&result);
    tool.exit_code = extract_pi_exit_code(&result);
    tool.output = Some(normalized.clone());
    tool.status = if is_error {
        ToolStatus::Failed
    } else {
        ToolStatus::Completed
    };
    if is_error {
        let text = normalized
            .as_str()
            .map(str::to_string)
            .filter(|s| !s.is_empty())
            .or_else(|| (!result.is_null()).then(|| result.to_string()))
            .unwrap_or_else(|| "Pi tool execution failed".into());
        tool.error = Some(text);
    } else {
        tool.error = None;
    }
    if !state.tool_order.contains(&call_id) {
        state.tool_order.push(call_id.clone());
    }
    state.tools.insert(call_id.clone(), tool.clone());
    let payload = if is_error {
        BerryEventPayload::ToolFailed { tool }
    } else {
        BerryEventPayload::ToolCompleted { tool }
    };
    let mut out = vec![AdapterEvent::new(payload).with_item(call_id.clone())];
    let now = crate::turn::now_ms();
    if crate::goal::is_goal_tool_name(&name) {
        let turn_id = state.turn_id.clone();
        let session_id = state.session_id.clone();
        out.extend(state.goal.handle_goal_tool_result(
            &name,
            &normalized,
            is_error,
            session_id.as_deref(),
            Some(&turn_id),
            now,
        ));
    }
    if crate::workflow::is_workflow_tool_name(&name) {
        let workflow_events =
            state
                .workflow
                .on_tool_result(&call_id, &name, &normalized, is_error, now);
        for event in &workflow_events {
            if matches!(
                event.payload,
                BerryEventPayload::WorkflowBackgrounded { .. }
                    | BerryEventPayload::WorkflowCompleted { .. }
                    | BerryEventPayload::WorkflowFailed { .. }
                    | BerryEventPayload::WorkflowCancelled { .. }
            ) {
                out.extend(
                    state
                        .background
                        .on_workflow_event(&event.payload, &call_id, now),
                );
            }
        }
        let turn_id = state.turn_id.clone();
        let session_id = state.session_id.clone().unwrap_or_default();
        out.extend(state.subagents.project_workflow_events(
            &workflow_events,
            "pi",
            &turn_id,
            &session_id,
        ));
        out.extend(workflow_events);
    }
    if crate::subagent::is_subagent_tool_name(&name) {
        out.extend(
            state
                .subagents
                .on_tool_end(&call_id, Some(&normalized), is_error),
        );
    }
    if state.background.tasks.get(&call_id).is_some_and(|task| {
        task.tool_call_id.as_deref() == Some(call_id.as_str()) || task.task_id == call_id
    }) {
        let text = normalized.as_str().map(String::from).or_else(|| {
            if normalized.is_null() {
                None
            } else {
                Some(normalized.to_string())
            }
        });
        out.extend(state.background.on_background_tool_result(
            &call_id,
            text.as_deref(),
            is_error,
            now,
        ));
    }
    out
}

// ---------------------------------------------------------------------------
// Compaction / plan / title
// ---------------------------------------------------------------------------

/// The thinking levels Pi takes (`set_thinking_level`), as the old Web names them.
const PI_THINKING_LEVELS: &[&str] = &["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/// How long Pi's own compaction may take: minutes without an event (the old
/// Web's Pi allowed two).
const COMPACT_TIMEOUT: Duration = Duration::from_secs(120);

fn handle_compaction_start(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    // Only a real `compaction_start` opens the lifecycle; duplicates are
    // ignored (legacy timeline parity).
    if state.compaction_active {
        return vec![];
    }
    state.compaction_active = true;
    state.compaction_count += 1;
    let id = format!("pi-compaction-{}-{}", state.turn_id, state.compaction_count);
    state.compaction_id = Some(id.clone());
    let reason = get_str(event, &["reason"]).unwrap_or_else(|| "threshold".into());
    vec![
        AdapterEvent::new(BerryEventPayload::CompactionStarted {
            compaction_id: Some(id.clone()),
            trigger: Some(reason),
            tokens_before: None,
        })
        .with_item(id),
    ]
}

fn handle_compaction_end(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    // Evidence gate: an `end` without an observed `start` is ignored.
    if !state.compaction_active {
        return vec![];
    }
    state.compaction_active = false;
    let id = state
        .compaction_id
        .take()
        .unwrap_or_else(|| format!("pi-compaction-{}", state.turn_id));
    crate::compaction::pi_compaction_end_events(&id, event)
}

fn parse_plan_entry(value: &Value) -> Option<PlanEntry> {
    match value {
        Value::String(s) if !s.trim().is_empty() => Some(PlanEntry {
            content: s.clone(),
            ..Default::default()
        }),
        Value::Object(_) => {
            let content = get_str(value, &["content", "text", "title", "subject", "step"])
                .unwrap_or_default();
            if content.trim().is_empty() {
                return None;
            }
            Some(PlanEntry {
                id: get_str(value, &["id", "key"]),
                content,
                status: get_str(value, &["status"]),
                priority: get_str(value, &["priority"]),
                active_form: get_str(value, &["activeForm", "active_form"]),
            })
        }
        _ => None,
    }
}

fn handle_plan_update(event: &Value, state: &PiTurnState) -> Vec<AdapterEvent> {
    let raw = event
        .get("plan")
        .or_else(|| event.get("todos"))
        .or_else(|| event.get("entries"))
        .or_else(|| event.get("items"))
        .or_else(|| event.get("steps"))
        .unwrap_or(event);
    let entries: Vec<PlanEntry> = match raw {
        Value::Array(items) => items.iter().filter_map(parse_plan_entry).collect(),
        _ => vec![],
    };
    if entries.is_empty() {
        return vec![];
    }
    let plan_id = format!("pi-plan-{}", state.turn_id);
    vec![
        AdapterEvent::new(BerryEventPayload::PlanUpdated {
            plan: PlanRecord {
                plan_id: plan_id.clone(),
                kind: Some("todo_list".into()),
                status: None,
                entries: Some(entries),
                markdown: None,
                source: Some("pi".into()),
                ..Default::default()
            },
        })
        .with_item(plan_id),
    ]
}

// ---------------------------------------------------------------------------
// Event handlers
// ---------------------------------------------------------------------------

fn handle_message_update(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    if let Some(ame) = event.get("assistantMessageEvent").filter(|v| v.is_object()) {
        let kind = ame.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match kind {
            "text_delta" | "thinking_delta" => {
                let Some(delta) = ame
                    .get("delta")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                else {
                    return vec![];
                };
                // Lazy-start a message only before any message_start has been
                // seen; after a message_end a late delta is stale (legacy
                // accumulator also requires an active message).
                if !state.message_active && state.message_seq == 0 {
                    ensure_message(state);
                }
                if !state.message_active {
                    return vec![];
                }
                let index = get_i64(ame, &["contentIndex", "content_index"])
                    .unwrap_or(0)
                    .max(0) as u32;
                return push_pi_delta(state, kind == "thinking_delta", index, delta);
            }
            "error" => {
                let message = extract_error_message(ame).unwrap_or_else(|| "Pi agent error".into());
                return fail_pi_turn(state, &message);
            }
            // start / done / *_start / *_end / toolcall_* carry no delta.
            _ => {}
        }
    }
    if let Some(message) = event.get("message") {
        if !state.message_active && state.message_seq == 0 {
            ensure_message(state);
        }
        if !state.message_active {
            return vec![];
        }
        return reconcile_pi_content(message, state);
    }
    vec![]
}

fn handle_message_end(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let message = event.get("message").cloned().unwrap_or(Value::Null);
    let role = message.get("role").and_then(|v| v.as_str());
    let allow_fallback = state.message_active || state.message_seq == 0;
    let mut out = Vec::new();
    if role != Some("user") && allow_fallback {
        out.extend(reconcile_pi_content(&message, state));
    }
    out.extend(flush_pi_streams(state));
    state.message_active = false;
    if role == Some("user") {
        return out;
    }
    out.extend(push_pi_usage_from_message(&message, state));
    out.extend(push_pi_message_outcome(&message, state));
    out
}

fn handle_turn_end(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let message = event.get("message").cloned().unwrap_or(Value::Null);
    let allow_fallback = state.message_active || state.message_seq == 0;
    let mut out = Vec::new();
    if allow_fallback
        && message.is_object()
        && message.get("role").and_then(|v| v.as_str()) != Some("user")
    {
        out.extend(reconcile_pi_content(&message, state));
    }
    out.extend(flush_pi_streams(state));
    state.message_active = false;
    if message.is_object() {
        out.extend(push_pi_usage_from_message(&message, state));
        out.extend(push_pi_message_outcome(&message, state));
    }
    if let Some(usage) = event.get("usage") {
        out.extend(push_pi_usage(usage, state));
    }
    out
}

fn handle_agent_end(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let out = flush_pi_streams(state);
    state.message_active = false;
    let will_retry = get_bool(event, &["willRetry", "will_retry"]).unwrap_or(false);
    // `agent_end` with willRetry=true is one failed attempt before Pi's
    // built-in retry; it is not the end of the prompt.
    if will_retry {
        return out;
    }
    if state.outcome.is_none() {
        state.outcome = Some("completed".into());
    }
    if state.stop_reason.is_none() {
        state.stop_reason = Some("completed".into());
    }
    state.terminal = true;
    let mut out = out;
    if state.outcome.as_deref() == Some("completed") {
        out.extend(state.diag.resolve());
    }
    out
}

fn handle_agent_settled(state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let out = flush_pi_streams(state);
    state.message_active = false;
    if !state.terminal {
        if state.outcome.is_none() {
            state.outcome = Some("completed".into());
        }
        if state.stop_reason.is_none() {
            state.stop_reason = Some("completed".into());
        }
        state.terminal = true;
    }
    out
}

fn handle_error_event(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    if get_bool(event, &["willRetry", "will_retry"]).unwrap_or(false) {
        let turn_id = state.turn_id.clone();
        let mut retry_event = event.clone();
        let message = extract_error_message(event).unwrap_or_else(|| "Pi agent error".into());
        if let Some(object) = retry_event.as_object_mut() {
            object
                .entry("errorMessage")
                .or_insert_with(|| Value::String(message));
        }
        return state.diag.pi_auto_retry_start(&retry_event, &turn_id);
    }
    let message = extract_error_message(event).unwrap_or_else(|| "Pi agent error".into());
    fail_pi_turn(state, &message)
}

// ---------------------------------------------------------------------------
// Pure parser
// ---------------------------------------------------------------------------

/// Parse one Pi RPC stdout event (a flat JSON object with a `type` field) into
/// adapter events, updating `state` (stream buffers, tool records, usage
/// dedupe, compaction lifecycle, terminal outcome). Unknown events are ignored
/// (debug log) and never panic.
pub fn parse_pi_event(event: &Value, state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let Some(obj) = event.as_object() else {
        return vec![];
    };
    let Some(kind) = obj.get("type").and_then(|v| v.as_str()) else {
        return vec![];
    };
    match kind {
        "message_start" => {
            let out = flush_pi_streams(state);
            state.message_seq += 1;
            state.text_streams.clear();
            state.thinking_streams.clear();
            state.message_active = true;
            state.last_usage = None;
            out
        }
        "message_update" => handle_message_update(event, state),
        "message_end" => handle_message_end(event, state),
        "turn_end" => handle_turn_end(event, state),
        "turn_start" => {
            state.last_usage = None;
            vec![]
        }
        "agent_end" => handle_agent_end(event, state),
        "agent_settled" => handle_agent_settled(state),
        "tool_execution_start" => handle_tool_start(event, state),
        "tool_execution_update" => handle_tool_update(event, state),
        "tool_execution_end" => handle_tool_end(event, state),
        "compaction_start" | "auto_compaction_start" => handle_compaction_start(event, state),
        "compaction_end" | "auto_compaction_end" => handle_compaction_end(event, state),
        "error" => handle_error_event(event, state),
        "auto_retry_start" => {
            let turn_id = state.turn_id.clone();
            state.diag.pi_auto_retry_start(event, &turn_id)
        }
        "auto_retry_end" => {
            let turn_id = state.turn_id.clone();
            state.diag.pi_auto_retry_end(event, &turn_id)
        }
        "summarization_retry_scheduled"
        | "summarization_retry_attempt_start"
        | "summarization_retry_finished" => state.diag.pi_summarization_retry(event),
        "extension_ui_request" => state.diag.pi_extension_notify(event),
        "plan_update" | "todo_update" | "plan_updated" | "todos_updated" => {
            handle_plan_update(event, state)
        }
        "session_info_changed" => match get_str(event, &["name", "title"]) {
            Some(title) => vec![AdapterEvent::new(BerryEventPayload::SessionTitleChanged {
                title,
            })],
            None => vec![],
        },
        "response" | "keep_alive" | "agent_start" | "entry_appended" => {
            vec![]
        }
        _ => {
            tracing::debug!(
                target: "berry_runner::pi",
                event_type = kind,
                "ignoring unhandled pi event"
            );
            vec![]
        }
    }
}

/// Terminalize projections at turn end (dangling compaction / workflow /
/// subagent / background / retry state).
pub fn flush_pi_turn(state: &mut PiTurnState) -> Vec<AdapterEvent> {
    let now = crate::turn::now_ms();
    let mut out = Vec::new();
    if state.compaction_active {
        state.compaction_active = false;
        let id = state
            .compaction_id
            .take()
            .unwrap_or_else(|| format!("pi-compaction-{}", state.turn_id));
        out.push(
            AdapterEvent::new(BerryEventPayload::CompactionFailed {
                compaction_id: Some(id.clone()),
                error: "turn ended before compaction completed".into(),
            })
            .with_item(id),
        );
    }
    out.extend(state.workflow.flush(now));
    out.extend(state.subagents.flush());
    out.extend(state.background.flush_lost("process_exit"));
    out.extend(state.diag.resolve());
    out
}

/// Convert the collected terminal state into the runner's normalized outcome.
pub fn outcome_from_state(state: &PiTurnState) -> AdapterOutcome {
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
                    .unwrap_or_else(|| "pi turn failed".to_string()),
            ),
        },
        _ => AdapterOutcome::failed(
            state
                .error
                .clone()
                .unwrap_or_else(|| "pi turn ended without an outcome".to_string()),
        ),
    }
}

// ---------------------------------------------------------------------------
// RPC connection plumbing
// ---------------------------------------------------------------------------

type PendingMap = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>>;

struct Connection {
    writer: mpsc::UnboundedSender<String>,
    pending: PendingMap,
    next_id: AtomicU64,
}

impl Connection {
    /// Send a Pi RPC command `{id, type, ...fields}` and await its response.
    async fn request(&self, command: &str, extra: Value) -> Result<Value, String> {
        let id = (self.next_id.fetch_add(1, Ordering::SeqCst) + 1).to_string();
        let (tx, rx) = oneshot::channel();
        lock_or_recover(&self.pending).insert(id.clone(), tx);
        let mut frame = match extra {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        frame.insert("id".into(), Value::String(id.clone()));
        frame.insert("type".into(), Value::String(command.to_string()));
        if self.writer.send(Value::Object(frame).to_string()).is_err() {
            lock_or_recover(&self.pending).remove(&id);
            return Err("pi stdin is closed".into());
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err("pi process closed before responding".into()),
        }
    }
}

enum TurnSignal {
    Terminal,
    Eof,
}

struct ReaderCtx {
    events: crate::adapter::EventSink,
    state: Arc<Mutex<PiTurnState>>,
    pending: PendingMap,
    signals: mpsc::UnboundedSender<TurnSignal>,
    saw_terminal: Mutex<bool>,
}

fn handle_frame(frame: Value, ctx: &ReaderCtx) {
    let frame_type = frame
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if frame_type.is_empty() {
        return;
    }
    if frame_type == "response" {
        let Some(id) = frame.get("id") else {
            return;
        };
        let key = match id {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let tx = lock_or_recover(&ctx.pending).remove(&key);
        if let Some(tx) = tx {
            let success = frame
                .get("success")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if success {
                let data = frame.get("data").cloned().unwrap_or(Value::Null);
                let _ = tx.send(Ok(data));
            } else {
                let error = frame
                    .get("error")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Unknown Pi error")
                    .to_string();
                let _ = tx.send(Err(error));
            }
        }
        return;
    }
    let (events, terminal) = {
        let mut state = lock_or_recover(&ctx.state);
        let was_terminal = state.terminal;
        let events = parse_pi_event(&frame, &mut state);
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
                        Ok(frame) => handle_frame(frame, &ctx),
                        Err(err) => {
                            tracing::warn!(error = %err, "pi: ignoring non-JSON stdout line");
                        }
                    }
                }
                Err(err) => {
                    tracing::warn!(error = %err, "pi: stdout read error");
                    break;
                }
            }
        }
        // EOF: fail every in-flight request so the turn does not hang.
        {
            let mut pending = lock_or_recover(&ctx.pending);
            for (_, tx) in pending.drain() {
                let _ = tx.send(Err("pi agent exited".into()));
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

async fn finish_child(
    child: &mut tokio::process::Child,
    reader_handle: tokio::task::JoinHandle<()>,
) {
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
    reader_handle.abort();
}

/// The thinking level Pi's state names (`thinkingLevel`, a level's name).
fn thinking_level_from_get_state(data: &Value) -> Option<String> {
    data.get("thinkingLevel")
        .or_else(|| data.get("thinking_level"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|level| !level.is_empty())
        .map(String::from)
}

fn model_from_get_state(data: &Value) -> Option<String> {
    data.get("model")
        .and_then(|model| get_str(model, &["id", "modelId", "model_id"]))
        .or_else(|| {
            data.get("model")
                .and_then(|model| model.as_str())
                .map(String::from)
        })
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

#[async_trait]
impl AgentAdapter for PiAdapter {
    fn name(&self) -> &'static str {
        "pi"
    }

    fn backend(&self) -> &'static str {
        "pi-rpc"
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        self.run_pi_turn(ctx, prompt, crate::adapter::EventSink::new(events), true)
            .await
    }
}

impl PiAdapter {
    /// One Pi turn — on the session the hub keeps for this one when `resume`
    /// is set, else on a session Pi starts.
    async fn run_pi_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: crate::adapter::EventSink,
        resume: bool,
    ) -> AdapterOutcome {
        // What was typed, before the conversation before it and the
        // attachments' paths are put in front: a command is looked for here.
        let bare = prompt.trim().to_string();
        // Kept as it came, for a start without the session (below).
        let prompt_as_it_came = prompt.clone();
        // The prompt's attachments are named to the agent by path, before the text.
        let prompt = crate::attachments::prompt_with_references(
            &crate::history::with_history(&prompt, &ctx.history),
            &ctx.attachments,
            false,
        );
        if self.command.is_empty() {
            let message = "pi agent command is empty".to_string();
            emit_error(&events, &ctx.turn_id, &message);
            return AdapterOutcome::failed(message);
        }
        let mut spawn_args: Vec<String> = self.command[1..].to_vec();
        let operator_has_session_flag = spawn_args
            .iter()
            .any(|a| a == "--session" || a.starts_with("--session="));
        // Whether this turn asked Pi for the hub's session by itself: only
        // then can it be started again without it (a session the operator's
        // spec names stays).
        let mut session_asked = false;
        if let Some(native) = ctx
            .native_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && resume
        {
            if operator_has_session_flag {
                tracing::info!(
                    session_id = %ctx.session_id,
                    native_session_id = native,
                    "pi --session already supplied in spec; operator value kept"
                );
            } else {
                spawn_args.push("--session".to_string());
                spawn_args.push(native.to_string());
                session_asked = true;
            }
        }
        let operator_has_model_flag = spawn_args
            .iter()
            .any(|a| a == "--model" || a.starts_with("--model="));
        if let Some(model) = ctx
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        {
            if operator_has_model_flag {
                tracing::info!(
                    session_id = %ctx.session_id,
                    model = model,
                    "pi --model already supplied in spec; operator value kept"
                );
            } else {
                spawn_args.push("--model".to_string());
                spawn_args.push(model.to_string());
            }
        }
        // The berry bridge over HTTP MCP + the extension that registers it:
        // Pi's RPC mode takes no stdio bridge. `bridge` aborts the server and
        // removes the extension file when the turn ends, on every exit path.
        let bridge_cwd = ctx
            .cwd
            .clone()
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        let bridge = crate::pi_extension::PiBridge::start(
            &bridge_cwd,
            &ctx.session_id,
            ctx.tools.as_ref(),
            ctx.bot.as_ref(),
        )
        .await;
        if let Some(path) = &bridge.extension_path {
            spawn_args.push("--extension".to_string());
            spawn_args.push(path.to_string_lossy().into_owned());
        }
        let mut cmd = Command::new(&self.command[0]);
        cmd.args(&spawn_args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(url) = &bridge.url {
            cmd.env("BERRY_PI_MCP_URL", url);
        }
        if let Some(tok_path) = &bridge.token_path {
            cmd.env("BERRY_PI_MCP_TOKEN_FILE", tok_path);
        }
        if let Some(cwd) = &ctx.cwd {
            cmd.current_dir(cwd);
        }
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                let message = format!("failed to spawn pi agent {}: {err}", self.command.join(" "));
                emit_error(&events, &ctx.turn_id, &message);
                return AdapterOutcome::failed(message);
            }
        };
        let child_pid = child.id();
        ctx.register_child_named(child_pid, "pi");
        // Stdio was requested piped right before spawn; if a handle is somehow
        // missing, fail the turn instead of panicking the runner (L-13).
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
            let message = "pi agent stdio was not piped".to_string();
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
                            target: "berry_runner::pi",
                            "pi stderr: {}",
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
            let mut state = PiTurnState::new(ctx.turn_id.clone());
            state.session_id = Some(ctx.session_id.clone());
            state
        }));
        let (signal_tx, mut signal_rx) = mpsc::unbounded_channel::<TurnSignal>();
        let reader_ctx = ReaderCtx {
            events: events.clone(),
            state: state.clone(),
            pending: pending.clone(),
            signals: signal_tx,
            saw_terminal: Mutex::new(false),
        };
        let reader_handle = spawn_reader(stdout, reader_ctx);

        // 1. get_state handshake (Pi's startup ready signal; also carries model).
        let state_res =
            match tokio::time::timeout(self.request_timeout, conn.request("get_state", json!({})))
                .await
            {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => Err(format!("get_state failed: {e}")),
                Err(_) => Err("get_state timed out".into()),
            };
        let state_data = match state_res {
            Ok(data) => data,
            Err(message) => {
                // Pi goes at its start when the session it was asked to
                // continue is not there: a session whose first turn wrote no
                // message leaves no session file, and Pi keeps a session only
                // once it has one. It is started once more without it — the
                // hub states the conversation before the prompt
                // (`history`), so nothing of it is lost — and the new
                // session's id is what the hub keeps from here on.
                if session_asked && message.contains("pi agent exited") {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        native_session_id = ?ctx.native_session_id,
                        "pi went at its start with the session it was asked to continue; started again without it"
                    );
                    ctx.unregister_child(child_pid);
                    finish_child(&mut child, reader_handle).await;
                    return Box::pin(self.run_pi_turn(
                        ctx,
                        prompt_as_it_came,
                        events.clone(),
                        false,
                    ))
                    .await;
                }
                emit_error(&events, &ctx.turn_id, &message);
                ctx.unregister_child(child_pid);
                finish_child(&mut child, reader_handle).await;
                return AdapterOutcome::failed(message);
            }
        };
        if let Some(model) = model_from_get_state(&state_data) {
            lock_or_recover(&state).model = Some(model);
        }
        // H-08: native Pi session id from get_state (or the resumed id).
        let native_pi_id = state_data
            .get("sessionId")
            .or_else(|| state_data.get("session_id"))
            .or_else(|| state_data.get("id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .or_else(|| ctx.native_session_id.clone());
        if let Some(native) = native_pi_id {
            events.set_native_session_id(native);
        }

        // The thinking level the session asks for (H-12), now that Pi's state
        // is known: a level Pi does not take, or does not answer, is not
        // insisted on — Pi keeps its own, and the turn goes on.
        if let Some(level) = ctx
            .reasoning_effort
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_lowercase)
            .filter(|level| PI_THINKING_LEVELS.contains(&level.as_str()))
        {
            let asked = tokio::time::timeout(
                self.request_timeout,
                conn.request("set_thinking_level", json!({ "level": level })),
            )
            .await;
            match asked {
                Ok(Ok(_)) => {
                    tracing::debug!(level = %level, "pi: thinking level set");
                    // What took may be less than what was asked — a model
                    // whose highest is `high`, asked `max` — and Pi says so
                    // only in its state: it answers every level with success.
                    // The hub is told which one took, so that the picker
                    // shows it, as dsh's does (H-12).
                    let state = tokio::time::timeout(
                        self.request_timeout,
                        conn.request("get_state", json!({})),
                    )
                    .await;
                    if let Ok(Ok(state)) = state
                        && let Some(effective) = thinking_level_from_get_state(&state)
                        && effective != level
                        && let Some(report) = &ctx.report_effort
                        && let Err(reason) = report.report(effective.clone()).await
                    {
                        tracing::warn!(
                            session_id = %ctx.session_id,
                            effort = %effective,
                            reason = %reason,
                            "the effort that took could not be told to the hub"
                        );
                    }
                }
                Ok(Err(err)) => {
                    tracing::debug!(error = %err, level = %level, "pi: thinking level refused; Pi's own is kept")
                }
                Err(_) => {
                    tracing::debug!(level = %level, "pi: thinking level not answered; Pi's own is kept")
                }
            }
        }

        // `/compact`, alone or with instructions for the summary, is Pi's own
        // compaction of the session — not a prompt, as the old Web's Pi ran
        // it. Its `compaction_start` / `compaction_end` are read as any other
        // event of the session; the turn is over when Pi answers.
        if let Some(rest) = bare.strip_prefix("/compact")
            && (rest.is_empty() || rest.starts_with(char::is_whitespace))
            && ctx.attachments.is_empty()
        {
            let instructions = rest.trim();
            let request = if instructions.is_empty() {
                json!({})
            } else {
                json!({ "customInstructions": instructions })
            };
            let compacted =
                tokio::time::timeout(COMPACT_TIMEOUT, conn.request("compact", request)).await;
            let outcome = match compacted {
                Ok(Ok(_)) => {
                    let _ = events.send(AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("info".to_string()),
                        title: None,
                        description: None,
                        message: Some("Pi compacted the conversation context.".to_string()),
                        code: None,
                        source: None,
                        data: None,
                        in_transcript: None,
                    }));
                    AdapterOutcome::completed(Some("compact".to_string()))
                }
                Ok(Err(err)) => {
                    let message = format!("Compaction failed: {err}");
                    emit_error(&events, &ctx.turn_id, &message);
                    AdapterOutcome::failed(message)
                }
                Err(_) => {
                    let message = "Compaction did not finish in time".to_string();
                    emit_error(&events, &ctx.turn_id, &message);
                    AdapterOutcome::failed(message)
                }
            };
            ctx.unregister_child(child_pid);
            finish_child(&mut child, reader_handle).await;
            return outcome;
        }

        // 2. prompt + stream until terminal (cancellable).
        let mut prompt_fut = Box::pin(conn.request("prompt", json!({"message": prompt})));
        let mut prompt_answered = false;
        let mut cancelled = false;
        let mut exit_error: Option<String> = None;
        let mut error_already_emitted = false;
        loop {
            tokio::select! {
                biased;
                res = &mut prompt_fut, if !prompt_answered => {
                    prompt_answered = true;
                    match res {
                        Ok(_) => {
                            if lock_or_recover(&state).terminal {
                                break;
                            }
                        }
                        Err(err) => {
                            exit_error = Some(format!("prompt failed: {err}"));
                            error_already_emitted = true;
                            emit_error(
                                &events,
                                &ctx.turn_id,
                                exit_error.as_deref().unwrap_or("prompt failed"),
                            );
                            break;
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
                                "pi agent exited before the turn completed".to_string()
                            );
                            break;
                        }
                    }
                }
                _ = ctx.cancel.cancelled(), if !cancelled => {
                    cancelled = true;
                    // Pi's abort cancels the active generation; the process stays
                    // in RPC mode.
                    let _ = tokio::time::timeout(
                        self.abort_timeout,
                        conn.request("abort", json!({})),
                    )
                    .await;
                    // Wait briefly for the cancelled terminal (agent_end / turn_end).
                    if !lock_or_recover(&state).terminal {
                        let _ = tokio::time::timeout(ABORT_SETTLE_GRACE, async {
                            loop {
                                tokio::select! {
                                    biased;
                                    res = &mut prompt_fut, if !prompt_answered => {
                                        prompt_answered = true;
                                        if res.is_err() || lock_or_recover(&state).terminal {
                                            break;
                                        }
                                    }
                                    sig = signal_rx.recv() => {
                                        match sig {
                                            Some(TurnSignal::Terminal)
                                            | Some(TurnSignal::Eof)
                                            | None => break,
                                        }
                                    }
                                }
                            }
                        })
                        .await;
                    }
                    break;
                }
            }
        }

        // Settle any open streams (messages first, then thinking), then
        // terminalize projections.
        let (flush_events, projection_events) = {
            let mut st = lock_or_recover(&state);
            let streams = flush_pi_streams(&mut st);
            let projections = flush_pi_turn(&mut st);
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
            if !error_already_emitted {
                emit_error(&events, &ctx.turn_id, &message);
            }
            AdapterOutcome::failed(message)
        } else {
            let outcome = {
                let st = lock_or_recover(&state);
                outcome_from_state(&st)
            };
            if outcome.outcome == "failed" {
                let error_emitted = lock_or_recover(&state).error_emitted;
                if !error_emitted {
                    emit_error(
                        &events,
                        &ctx.turn_id,
                        outcome.error.as_deref().unwrap_or("pi turn failed"),
                    );
                }
            }
            outcome
        };

        ctx.unregister_child(child_pid);
        finish_child(&mut child, reader_handle).await;
        outcome
    }
}

#[cfg(test)]
mod tests {
    use super::thinking_level_from_get_state;
    use serde_json::json;

    #[test]
    fn the_thinking_level_is_read_as_pi_states_it() {
        // The shape of Pi 1.11's answer to `get_state`, as read on 2026-12-28.
        let state = json!({
            "type": "response", "command": "get_state", "success": true,
            "data": {"thinkingLevel": "high", "isStreaming": false, "model": {"id": "glm-5.4"}}
        });
        assert_eq!(
            thinking_level_from_get_state(&state["data"]).as_deref(),
            Some("high")
        );
        assert_eq!(
            thinking_level_from_get_state(&json!({"thinkingLevel": "  "})),
            None,
            "a blank level is none"
        );
        assert_eq!(thinking_level_from_get_state(&json!({})), None);
        assert_eq!(
            thinking_level_from_get_state(&json!({"thinkingLevel": 3})),
            None,
            "a level is a name, not a number"
        );
    }
}
