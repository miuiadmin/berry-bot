//! Claude Code CLI adapter: `claude -p <prompt> --output-format stream-json
//! --verbose --include-partial-messages`.
//!
//! Parsing is split into a pure function `parse_claude_line` so it can be
//! unit tested with fixture lines without a real `claude` binary.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;
use berry_protocol::{
    BerryEventPayload, ErrorRecord, PlanEntry, PlanRecord, StreamRef, ToolCallRecord, ToolKind,
    ToolStatus, UsageRecord,
};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::mpsc;

use crate::adapter::{AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext};

pub struct ClaudeAdapter {
    command: String,
    extra_args: Vec<String>,
    /// Where the launch settings files are written; the runner's state when
    /// unset (tests point it elsewhere).
    launch_settings_dir: Option<PathBuf>,
}

impl ClaudeAdapter {
    pub fn new(command: Option<String>) -> Self {
        let command = command
            .filter(|c| !c.trim().is_empty())
            .or_else(|| {
                std::env::var("BERRY_CLAUDE_PATH")
                    .ok()
                    .filter(|c| !c.trim().is_empty())
            })
            .unwrap_or_else(|| "claude".to_string());
        Self {
            command,
            extra_args: Vec::new(),
            launch_settings_dir: None,
        }
    }

    /// Write the launch settings files into `dir` instead of the runner's state.
    pub fn with_launch_settings_dir(mut self, dir: impl Into<PathBuf>) -> Self {
        self.launch_settings_dir = Some(dir.into());
        self
    }

    pub fn from_spec(spec: &str) -> Self {
        let spec = spec.trim();
        if spec == "claude" {
            return Self::new(None);
        }
        let rest = spec
            .strip_prefix("claude:")
            .or_else(|| spec.strip_prefix("claude "))
            .unwrap_or("")
            .trim();
        let mut args: Vec<String> = rest.split_whitespace().map(String::from).collect();
        let mut adapter = if spec.starts_with("claude:") && !args.is_empty() {
            let command = args.remove(0);
            Self {
                command,
                extra_args: args,
                launch_settings_dir: None,
            }
        } else {
            let mut a = Self::new(None);
            a.extra_args = args;
            a
        };
        adapter.normalize_command();
        adapter
    }

    fn normalize_command(&mut self) {
        if self.command.trim().is_empty() {
            self.command = "claude".to_string();
        }
    }

    pub fn command(&self) -> &str {
        &self.command
    }
}

/// Mutable per-turn parse state for the Claude stream-json output.
#[derive(Debug, Default)]
pub struct ClaudeTurnState {
    pub turn_id: String,
    /// Accumulated assistant text emitted so far.
    pub text: String,
    /// Whether any text delta has been emitted this turn (prevents duplicate
    /// emission from the `assistant` aggregate line).
    pub text_streamed: bool,
    pub text_settled: bool,
    pub thinking: String,
    pub thinking_settled: bool,
    pub tools: HashMap<String, ToolCallRecord>,
    /// `"completed"` | `"failed"` from the `result` line.
    pub outcome: Option<String>,
    pub stop_reason: Option<String>,
    pub num_turns: Option<u32>,
    pub duration_ms: Option<i64>,
    pub error: Option<String>,
    pub usage: Option<UsageRecord>,
    /// What the last API call of the turn had in its context (the `assistant`
    /// line's usage); the `result` line's usage is the turn's cost over all its
    /// calls, not a context.
    pub last_call_context_tokens: Option<i64>,
    /// Runner session id until a Claude `system/init` frame names the native
    /// session id (used for goal ids / fallbacks).
    pub session_id: Option<String>,
    /// H-08: native Claude session id from the `system/init` frame (used for
    /// resume persistence and `source.nativeSessionId`).
    pub native_session_id: Option<String>,
    pub goal: crate::goal::GoalState,
    pub background: crate::background::BackgroundState,
    pub subagents: crate::subagent::SubagentState,
    pub workflow: crate::workflow::WorkflowState,
    pub compaction: crate::compaction::CompactionState,
    pub diag: crate::diag::DiagState,
}

/// What one Claude call had in its context, from the usage of its message:
/// Claude reports the input it did not find in the cache and the cache it read
/// or wrote as three figures, and only their sum is what the model was given —
/// a fully cached call reports an uncached input of about a hundred tokens,
/// which on its own reads as an almost empty context.
fn call_context_tokens(usage: Option<&Value>) -> Option<i64> {
    let usage = usage.filter(|v| v.is_object())?;
    let figure = |key: &str| usage.get(key).and_then(|v| v.as_i64()).unwrap_or(0);
    let input = figure("input_tokens");
    let cached = figure("cache_read_input_tokens") + figure("cache_creation_input_tokens");
    (input > 0 || cached > 0).then_some(input + cached)
}

impl ClaudeTurnState {
    pub fn new(turn_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            ..Default::default()
        }
    }

    fn text_stream(&self) -> StreamRef {
        StreamRef::text(format!("msg-{}", self.turn_id))
    }

    fn thinking_stream(&self) -> StreamRef {
        StreamRef::reasoning(format!("think-{}", self.turn_id))
    }
}

/// Map a Claude tool name to the canonical `ToolKind`.
pub fn map_tool_name(name: &str) -> ToolKind {
    match name.to_ascii_lowercase().as_str() {
        "read" | "notebookread" => ToolKind::Read,
        "edit" | "write" | "notebookedit" | "multiedit" => ToolKind::Edit,
        "delete" | "remove" => ToolKind::Delete,
        "move" | "rename" => ToolKind::Move,
        "bash" | "bashoutput" | "killbash" | "killshell" | "shell" | "powershell" => {
            ToolKind::Execute
        }
        "monitor" => ToolKind::Execute,
        "grep" | "glob" | "ls" => ToolKind::Search,
        "webfetch" | "websearch" => ToolKind::Fetch,
        "task" | "agent" => ToolKind::Subagent,
        "exitplanmode" | "exit_plan_mode" => ToolKind::SwitchMode,
        "todowrite" | "todoread" => ToolKind::Other,
        other if other.starts_with("task:") || other.starts_with("agent:") => ToolKind::Subagent,
        _ => ToolKind::Other,
    }
}

fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn sidechain_parent_id(value: &Value) -> Option<String> {
    value
        .get("parent_tool_use_id")
        .or_else(|| value.get("parentToolUseId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn claude_tool_result_text(content: &Value) -> Option<String> {
    match content {
        Value::String(text) => {
            if text.is_empty() {
                None
            } else {
                Some(text.clone())
            }
        }
        Value::Array(blocks) => {
            let parts: Vec<&str> = blocks
                .iter()
                .filter_map(Value::as_object)
                .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|block| block.get("text").and_then(Value::as_str))
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        Value::Null => None,
        other => other
            .get("text")
            .and_then(Value::as_str)
            .map(String::from)
            .or_else(|| Some(other.to_string())),
    }
}

fn claude_plan_id(state: &ClaudeTurnState) -> String {
    format!("claude-plan-{}", state.turn_id)
}

fn claude_todo_plan_events(
    state: &ClaudeTurnState,
    name: &str,
    input: Option<&Value>,
) -> Vec<AdapterEvent> {
    let lower = name.to_ascii_lowercase();
    let plan_id = claude_plan_id(state);
    match lower.as_str() {
        "todowrite" => {
            let Some(input) = input else {
                return vec![];
            };
            let Some(items) = input
                .get("todos")
                .or_else(|| input.get("items"))
                .and_then(Value::as_array)
            else {
                return vec![];
            };
            let mut entries = Vec::new();
            for item in items {
                let Some(object) = item.as_object() else {
                    continue;
                };
                let content = object
                    .get("content")
                    .or_else(|| object.get("text"))
                    .or_else(|| object.get("title"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let Some(content) = content else {
                    continue;
                };
                entries.push(PlanEntry {
                    id: object.get("id").and_then(Value::as_str).map(String::from),
                    content: content.to_string(),
                    status: object
                        .get("status")
                        .and_then(Value::as_str)
                        .map(String::from),
                    priority: object
                        .get("priority")
                        .and_then(Value::as_str)
                        .map(String::from),
                    active_form: object
                        .get("activeForm")
                        .or_else(|| object.get("active_form"))
                        .and_then(Value::as_str)
                        .map(String::from),
                });
            }
            if entries.is_empty() {
                return vec![
                    AdapterEvent::new(BerryEventPayload::PlanRemoved {
                        plan_id: plan_id.clone(),
                    })
                    .with_item(plan_id),
                ];
            }
            let all_completed = entries
                .iter()
                .all(|entry| entry.status.as_deref() == Some("completed"));
            let any_progress = entries.iter().any(|entry| {
                matches!(
                    entry.status.as_deref(),
                    Some("in_progress") | Some("active")
                )
            });
            let status = if all_completed {
                "completed"
            } else if any_progress {
                "in_progress"
            } else {
                "pending"
            };
            vec![
                AdapterEvent::new(BerryEventPayload::PlanUpdated {
                    plan: PlanRecord {
                        plan_id: plan_id.clone(),
                        kind: Some("todo_list".into()),
                        status: Some(status.to_string()),
                        entries: Some(entries),
                        markdown: None,
                        source: Some("claude".into()),
                    },
                })
                .with_item(plan_id),
            ]
        }
        "exitplanmode" | "exit_plan_mode" => {
            let from_input = input
                .and_then(|value| {
                    value
                        .get("plan")
                        .or_else(|| value.get("markdown"))
                        .or_else(|| value.get("content"))
                        .and_then(Value::as_str)
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let markdown = from_input.or_else(|| {
                let text = state.text.trim();
                if text.is_empty() {
                    None
                } else {
                    Some(text.to_string())
                }
            });
            let Some(markdown) = markdown else {
                return vec![];
            };
            vec![
                AdapterEvent::new(BerryEventPayload::PlanUpdated {
                    plan: PlanRecord {
                        plan_id: plan_id.clone(),
                        kind: Some("proposed_plan".into()),
                        status: Some("proposed".into()),
                        entries: None,
                        markdown: Some(markdown),
                        source: Some("claude".into()),
                    },
                })
                .with_item(plan_id),
            ]
        }
        _ => vec![],
    }
}

fn claude_tool_has_background_meta(input: &Value) -> bool {
    input
        .get("run_in_background")
        .or_else(|| input.get("runInBackground"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Parse one line of Claude stream-json output into adapter events, mutating
/// `state` as it goes.
pub fn parse_claude_line(line: &str, state: &mut ClaudeTurnState) -> Vec<AdapterEvent> {
    parse_claude_line_at(line, state, crate::turn::now_ms())
}

/// Like [`parse_claude_line`] with an explicit clock for deterministic
/// time-derived goal fields.
pub fn parse_claude_line_at(
    line: &str,
    state: &mut ClaudeTurnState,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return out;
    }
    let value: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return out,
    };
    // Tolerate legacy role-wrapped envelopes (`{role:"agent", content:{type:
    // "output", data:{type:"system", ...}}}`) for out-of-band system frames.
    let value = if value.get("type").is_some() {
        value
    } else if let Some(data) = value
        .get("content")
        .and_then(|c| c.get("data"))
        .filter(|data| data.get("type").is_some())
    {
        data.clone()
    } else if let Some(data) = value.get("data").filter(|data| data.get("type").is_some()) {
        data.clone()
    } else {
        value
    };
    let kind = match value.get("type").and_then(|v| v.as_str()) {
        Some(k) => k,
        None => return out,
    };
    match kind {
        "system" => {
            let subtype = str_at(&value, "subtype").unwrap_or("");
            match subtype {
                "init" => {
                    if let Some(session_id) = value
                        .get("session_id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        state.native_session_id = Some(session_id.to_string());
                        state.session_id = Some(session_id.to_string());
                    }
                }
                "status" | "compact_boundary" => {
                    out.extend(
                        state
                            .compaction
                            .claude_system(&value, &state.turn_id, now_ms),
                    );
                }
                "api_error" => {
                    out.extend(state.diag.claude_api_error(&value, &state.turn_id));
                }
                "background_tasks_changed" => {
                    if let Some(tasks) = crate::background::parse_claude_background_tasks(&value) {
                        out.extend(state.background.snapshot(tasks));
                    }
                }
                _ => {
                    // Tolerate role-wrapped background task snapshots and
                    // unknown future system subtypes without failing the turn.
                    if let Some(tasks) = crate::background::parse_claude_background_tasks(&value) {
                        out.extend(state.background.snapshot(tasks));
                    }
                }
            }
        }
        "active_goal" | "goal_status" => {
            out.extend(
                state
                    .goal
                    .handle_claude_frame(&value, state.session_id.as_deref(), now_ms),
            );
        }
        "rate_limit_event" => {
            out.extend(state.diag.claude_rate_limit_event(&value));
        }
        "task_started" | "task_progress" | "task_notification" => {
            out.extend(
                state
                    .background
                    .handle_claude_task_frame(kind, &value, now_ms),
            );
            out.extend(claude_workflow_task_finished(state, kind, &value, now_ms));
        }
        "stream_event" => {
            let Some(sidechain) = sidechain_parent_id(&value) else {
                // Only main-agent stream deltas feed the main streams; sidechain
                // (subagent) output is attributed through subagent.* and never
                // streamed as main text (legacy streamSnapshots rule).
                let event = match value.get("event") {
                    Some(e) => e,
                    None => return out,
                };
                match str_at(event, "type") {
                    // The message being generated states what went into its
                    // context (uncached input plus the cache it read and
                    // wrote) before its first delta. Take it from here: an
                    // assistant frame that ends the call may carry no usage of
                    // its own, and the result's usage is the turn's sum.
                    Some("message_start") => {
                        if let Some(usage) = event.get("message").and_then(|m| m.get("usage"))
                            && let Some(context) = call_context_tokens(Some(usage))
                        {
                            state.last_call_context_tokens = Some(context);
                        }
                        return out;
                    }
                    Some("content_block_delta") => {}
                    _ => return out,
                }
                let delta = match event.get("delta") {
                    Some(d) => d,
                    None => return out,
                };
                match str_at(delta, "type") {
                    Some("text_delta") => {
                        if let Some(text) = str_at(delta, "text").filter(|t| !t.is_empty()) {
                            // A stream's offset counts characters, as every
                            // reader of it does: in bytes, text in Chinese
                            // reads as a stream that lost its place.
                            let offset = state.text.chars().count() as u64;
                            state.text.push_str(text);
                            state.text_streamed = true;
                            out.push(AdapterEvent::new(BerryEventPayload::MessageDelta {
                                stream: state.text_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            }));
                        }
                    }
                    Some("thinking_delta") => {
                        let text = str_at(delta, "thinking").or_else(|| str_at(delta, "text"));
                        if let Some(text) = text.filter(|t| !t.is_empty()) {
                            let offset = state.thinking.chars().count() as u64;
                            state.thinking.push_str(text);
                            out.push(AdapterEvent::new(BerryEventPayload::ThinkingDelta {
                                stream: state.thinking_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            }));
                        }
                    }
                    _ => {}
                }
                return out;
            };
            let _ = sidechain;
        }
        "assistant" => {
            let sidechain = sidechain_parent_id(&value);
            // The main conversation's calls alone say what its context is; a
            // subagent's line carries the subagent's smaller one.
            if sidechain.is_none()
                && let Some(message) = value.get("message")
                && let Some(context) = call_context_tokens(message.get("usage"))
            {
                state.last_call_context_tokens = Some(context);
            }
            let content = match value
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                Some(c) => c,
                None => return out,
            };
            for block in content {
                match str_at(block, "type") {
                    Some("text") => {
                        if sidechain.is_some() {
                            continue;
                        }
                        if let Some(text) = str_at(block, "text").filter(|t| !t.is_empty()) {
                            // Only emit if the streaming path did not already
                            // accumulate text this turn.
                            if !state.text_streamed && state.text.is_empty() {
                                state.text.push_str(text);
                                state.text_streamed = true;
                                out.push(AdapterEvent::new(BerryEventPayload::MessageDelta {
                                    stream: state.text_stream(),
                                    offset: 0,
                                    delta: text.to_string(),
                                    revision: Some(1),
                                }));
                            }
                        }
                    }
                    Some("tool_use") => {
                        let id = str_at(block, "id")
                            .map(String::from)
                            .unwrap_or_else(|| format!("tool-{}", state.tools.len() + 1));
                        let name = str_at(block, "name").unwrap_or("").to_string();
                        let input = block.get("input").filter(|v| !v.is_null()).cloned();
                        let record = ToolCallRecord {
                            call_id: id.clone(),
                            native_call_id: Some(id.clone()),
                            name: Some(name.clone()),
                            native_name: Some(name.clone()),
                            title: None,
                            kind: map_tool_name(&name),
                            status: ToolStatus::InProgress,
                            input: input.clone(),
                            ..Default::default()
                        };
                        state.tools.insert(id.clone(), record.clone());
                        let mut event = AdapterEvent::new(BerryEventPayload::ToolStarted {
                            tool: record.clone(),
                        })
                        .with_item(id.clone());
                        if let Some(parent) = &sidechain {
                            event = event.with_agent(Some(parent.clone()), None);
                        }
                        out.push(event);
                        if sidechain.is_some() {
                            continue;
                        }
                        if let Some(events) = claude_special_tool_start(
                            state,
                            &id,
                            &name,
                            input.as_ref(),
                            &record,
                            now_ms,
                        ) {
                            out.extend(events);
                        }
                    }
                    _ => {}
                }
            }
        }
        "user" => {
            let sidechain = sidechain_parent_id(&value);
            let content = match value
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                Some(c) => c,
                None => return out,
            };
            for block in content {
                if str_at(block, "type") != Some("tool_result") {
                    continue;
                }
                let call_id = match str_at(block, "tool_use_id") {
                    Some(id) => id.to_string(),
                    None => continue,
                };
                let is_error = block
                    .get("is_error")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let content_value = block.get("content").cloned().unwrap_or(Value::Null);
                let mut record =
                    state
                        .tools
                        .get(&call_id)
                        .cloned()
                        .unwrap_or_else(|| ToolCallRecord {
                            call_id: call_id.clone(),
                            native_call_id: Some(call_id.clone()),
                            ..Default::default()
                        });
                record.call_id = call_id.clone();
                if record.native_call_id.is_none() {
                    record.native_call_id = Some(call_id.clone());
                }
                record.output = Some(content_value.clone());
                if is_error {
                    record.status = ToolStatus::Failed;
                    record.error = Some(match &content_value {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    });
                } else {
                    record.status = ToolStatus::Completed;
                }
                state.tools.insert(call_id.clone(), record.clone());
                let payload = if is_error {
                    BerryEventPayload::ToolFailed {
                        tool: record.clone(),
                    }
                } else {
                    BerryEventPayload::ToolCompleted {
                        tool: record.clone(),
                    }
                };
                let mut event = AdapterEvent::new(payload).with_item(call_id.clone());
                if let Some(parent) = &sidechain {
                    event = event.with_agent(Some(parent.clone()), None);
                }
                out.push(event);
                if sidechain.is_some() {
                    continue;
                }
                let tool_name = record.name.clone().unwrap_or_default();
                out.extend(claude_special_tool_result(
                    state,
                    &call_id,
                    &tool_name,
                    &content_value,
                    is_error,
                    now_ms,
                ));
            }
        }
        "result" => {
            let subtype = str_at(&value, "subtype");
            let is_error = value
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || subtype.map(|s| s.starts_with("error")).unwrap_or(false)
                || value.get("error").is_some_and(|v| v != &Value::Null);

            if let Some(usage) = value.get("usage").filter(|v| v.is_object()) {
                let input_tokens = usage
                    .get("input_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let output_tokens = usage
                    .get("output_tokens")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let cache_read_tokens = usage
                    .get("cache_read_input_tokens")
                    .and_then(|v| v.as_i64());
                let cache_creation_tokens = usage
                    .get("cache_creation_input_tokens")
                    .and_then(|v| v.as_i64());
                let model = str_at(&value, "model");
                // The result names each model it used with the context window
                // the CLI resolved for it; that is the figure for the status
                // bar's "of N", not an estimate from the model's name.
                let context_window = value
                    .get("modelUsage")
                    .and_then(|v| v.as_object())
                    .and_then(|by_model| {
                        by_model
                            .get(model.unwrap_or_default())
                            .or_else(|| by_model.values().next())
                            .and_then(|entry| entry.get("contextWindow"))
                            .and_then(|v| v.as_i64())
                            .filter(|window| *window > 0)
                    });
                let record = UsageRecord {
                    input_tokens,
                    output_tokens,
                    total_tokens: Some(input_tokens + output_tokens),
                    thought_tokens: None,
                    cache_read_tokens,
                    cache_creation_tokens,
                    // The context of the turn's last call, never the turn's
                    // cost: the figures above are summed over every call of
                    // the turn, and a forty-tool turn re-read its cache forty
                    // times. When no call reported a context of its own, say
                    // nothing — a turn total read as one call's context is
                    // tens of millions for a 1M window, not a measurement.
                    context_tokens: state.last_call_context_tokens,
                    context_window,
                    model: model.map(str::to_string),
                };
                state.usage = Some(record.clone());
                out.push(AdapterEvent::new(BerryEventPayload::UsageUpdated {
                    usage: record,
                }));
            }

            state.stop_reason = match str_at(&value, "stop_reason") {
                Some(s) => Some(s.to_string()),
                None => match subtype {
                    Some("success") => Some("end_turn".to_string()),
                    Some(other) => Some(other.to_string()),
                    None => None,
                },
            };
            state.num_turns = value
                .get("num_turns")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32);
            state.duration_ms = value.get("duration_ms").and_then(|v| v.as_i64());
            if is_error {
                state.outcome = Some("failed".into());
                let message = str_at(&value, "result")
                    .map(String::from)
                    .or_else(|| str_at(&value, "error").map(String::from))
                    .unwrap_or_else(|| format!("claude error: {}", subtype.unwrap_or("unknown")));
                state.error = Some(message.clone());
                let kind = crate::diag::classify_error_kind(&message, subtype);
                out.push(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
                    error: ErrorRecord {
                        id: format!("claude-result-error-{}", state.turn_id),
                        kind: kind.to_string(),
                        message,
                        code: subtype.map(String::from),
                        retryable: Some(false),
                        source: Some("claude".to_string()),
                        ..Default::default()
                    },
                }));
            } else {
                state.outcome = Some("completed".into());
                out.extend(state.diag.resolve());
            }
        }
        _ => {}
    }
    out
}

/// A Claude `task_notification` that ends a background workflow's task tells
/// the workflow axis too: the workflow record moves to completed/failed/
/// cancelled with the task (job_id is the task id).
fn claude_workflow_task_finished(
    state: &mut ClaudeTurnState,
    kind: &str,
    value: &Value,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    if kind != "task_notification" {
        return vec![];
    }
    let Some(task_id) = str_at(value, "task_id")
        .or_else(|| str_at(value, "taskId"))
        .or_else(|| str_at(value, "id"))
    else {
        return vec![];
    };
    let raw = str_at(value, "status")
        .or_else(|| str_at(value, "state"))
        .or_else(|| str_at(value, "outcome"))
        .unwrap_or("")
        .to_ascii_lowercase()
        .replace([' ', '-'], "_");
    let status = match raw.as_str() {
        "completed" | "complete" | "done" | "success" | "succeeded" => "completed",
        "failed" | "error" => "failed",
        "cancelled" | "canceled" | "stopped" | "stopping" => "cancelled",
        _ => return vec![],
    };
    let error = str_at(value, "error")
        .or_else(|| str_at(value, "errorMessage"))
        .or_else(|| str_at(value, "error_message"));
    state
        .workflow
        .on_background_task_finished(task_id, status, error, now_ms)
}

fn claude_special_tool_start(
    state: &mut ClaudeTurnState,
    call_id: &str,
    name: &str,
    input: Option<&Value>,
    record: &ToolCallRecord,
    now_ms: i64,
) -> Option<Vec<AdapterEvent>> {
    let mut events = Vec::new();
    events.extend(claude_todo_plan_events(state, name, input));
    if crate::workflow::is_workflow_tool_name(name) {
        let turn_id = state.turn_id.clone();
        let wf_events = state
            .workflow
            .on_tool_start(call_id, name, input, &turn_id, now_ms);
        // Claude Code's workflow tool runs its own agents and reports the
        // workflow as a tool card; do not synthesize subagent cards from the
        // script's static labels (dynamic labels truncated, a failed script
        // parse would show pseudo-agents as failed subagents).
        events.extend(wf_events);
    }
    if crate::subagent::is_subagent_tool_name(name) {
        let session_id = state.session_id.clone().unwrap_or_default();
        events.extend(state.subagents.on_tool_start(
            call_id,
            name,
            input,
            &state.turn_id.clone(),
            &session_id,
            "claude",
            None,
            None,
            now_ms,
        ));
    }
    if let Some(input) = input
        && claude_tool_has_background_meta(input)
    {
        events.extend(
            state
                .background
                .on_background_tool_start(call_id, name, input, record, now_ms),
        );
    }
    if events.is_empty() {
        None
    } else {
        Some(events)
    }
}

fn claude_special_tool_result(
    state: &mut ClaudeTurnState,
    call_id: &str,
    tool_name: &str,
    content_value: &Value,
    is_error: bool,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let mut events = Vec::new();
    let text = claude_tool_result_text(content_value);
    if crate::goal::is_goal_tool_name(tool_name) {
        events.extend(state.goal.handle_goal_tool_result(
            tool_name,
            content_value,
            is_error,
            state.session_id.as_deref(),
            Some(&state.turn_id.clone()),
            now_ms,
        ));
    }
    if crate::workflow::is_workflow_tool_name(tool_name) {
        let workflow_events =
            state
                .workflow
                .on_tool_result(call_id, tool_name, content_value, is_error, now_ms);
        for event in &workflow_events {
            if matches!(
                event.payload,
                BerryEventPayload::WorkflowBackgrounded { .. }
                    | BerryEventPayload::WorkflowCompleted { .. }
                    | BerryEventPayload::WorkflowFailed { .. }
                    | BerryEventPayload::WorkflowCancelled { .. }
            ) {
                events.extend(
                    state
                        .background
                        .on_workflow_event(&event.payload, call_id, now_ms),
                );
            }
        }
        events.extend(workflow_events);
    }
    if crate::subagent::is_subagent_tool_name(tool_name) {
        events.extend(
            state
                .subagents
                .on_tool_end(call_id, Some(content_value), is_error),
        );
    }
    if state.background.tasks.get(call_id).is_some_and(|task| {
        task.tool_call_id.as_deref() == Some(call_id) || task.task_id == call_id
    }) {
        events.extend(state.background.on_background_tool_result(
            call_id,
            text.as_deref(),
            is_error,
            now_ms,
        ));
    }
    events
}

/// Terminalize every open projection at turn end: dangling compaction,
/// workflows, subagents, background tasks (lost on process exit) and retry
/// state.
pub fn flush_claude_turn(state: &mut ClaudeTurnState) -> Vec<AdapterEvent> {
    let now = crate::turn::now_ms();
    let mut out = Vec::new();
    out.extend(
        state
            .compaction
            .flush("turn ended before compaction completed"),
    );
    out.extend(state.workflow.flush(now));
    out.extend(state.subagents.flush());
    out.extend(state.background.flush_lost("session_ended"));
    out.extend(state.diag.resolve());
    out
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

fn flush_settlements(state: &mut ClaudeTurnState, events: &crate::adapter::EventSink) {
    if !state.text.is_empty() && !state.text_settled {
        state.text_settled = true;
        let _ = events.send(AdapterEvent::new(BerryEventPayload::MessageSettled {
            stream: state.text_stream(),
            item_id: Some(format!("msg-{}", state.turn_id)),
            final_text: state.text.clone(),
            supersedes_stream_id: None,
        }));
    }
    if !state.thinking.is_empty() && !state.thinking_settled {
        state.thinking_settled = true;
        let _ = events.send(AdapterEvent::new(BerryEventPayload::ThinkingSettled {
            stream: state.thinking_stream(),
            item_id: Some(format!("think-{}", state.turn_id)),
            final_text: state.thinking.clone(),
            supersedes_stream_id: None,
        }));
    }
}

struct ClaudeAttempt {
    state: ClaudeTurnState,
    cancelled: bool,
    exit_status: Option<std::process::ExitStatus>,
    lines_seen: u64,
    spawn_error: Option<String>,
    capture_error: Option<String>,
}

impl ClaudeAdapter {
    /// Run one `claude` child process for a turn. `resume` adds `--resume <id>`
    /// unless the operator's extra args already select a session.
    async fn run_claude_attempt(
        &self,
        ctx: &TurnContext,
        prompt: &str,
        resume: Option<&str>,
        events: &crate::adapter::EventSink,
    ) -> ClaudeAttempt {
        let mut state = ClaudeTurnState::new(ctx.turn_id.clone());
        state.session_id = Some(ctx.session_id.clone());
        // `hub.command.session_config` → `--permission-mode <mode>` on the next
        // spawn. Operator-supplied extra args carrying the flag win.
        let operator_has_permission_flag = self
            .extra_args
            .iter()
            .any(|arg| arg == "--permission-mode" || arg.starts_with("--permission-mode="));
        let permission_flag = match crate::commands::claude_cli_permission_mode(
            ctx.session_config.permission_mode.as_deref(),
            ctx.session_config.interaction_mode.as_deref(),
        ) {
            Ok(Some(mode)) => {
                if operator_has_permission_flag {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        mode = mode,
                        "session_config: --permission-mode already supplied in extra args; operator value kept"
                    );
                    None
                } else {
                    Some(mode)
                }
            }
            Ok(None) => None,
            Err(reason) => {
                tracing::warn!(
                    session_id = %ctx.session_id,
                    reason = %reason,
                    "session_config: claude mode recorded but not applied"
                );
                None
            }
        };
        let operator_has_model_flag = self
            .extra_args
            .iter()
            .any(|arg| arg == "--model" || arg.starts_with("--model="));
        // With a launch plan the model is the plan's (the session's stored
        // value may name the gateway rather than the model); else what the
        // session stores.
        let model_flag = match crate::model_launch::claude_model(
            ctx.model_launch.as_ref(),
            ctx.model.as_deref(),
        )
        .map(str::trim)
        .filter(|m| !m.is_empty())
        {
            Some(model) => {
                if operator_has_model_flag {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        model = model,
                        "model override already supplied in extra args; operator value kept"
                    );
                    None
                } else {
                    Some(model.to_string())
                }
            }
            None => None,
        };
        let operator_has_effort_flag = self
            .extra_args
            .iter()
            .any(|arg| arg == "--effort" || arg.starts_with("--effort="));
        let effort_flag = match crate::model_launch::claude_effort(ctx.reasoning_effort.as_deref())
        {
            Some(effort) if operator_has_effort_flag => {
                tracing::info!(
                    session_id = %ctx.session_id,
                    effort = %effort,
                    "effort already supplied in extra args; operator value kept"
                );
                None
            }
            effort => effort,
        };
        let operator_has_resume_flag = self.extra_args.iter().any(|arg| {
            matches!(
                arg.as_str(),
                "--resume" | "-r" | "--continue" | "-c" | "--fork-session"
            ) || arg.starts_with("--resume=")
        });
        let resume_flag = match resume.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => {
                if operator_has_resume_flag {
                    tracing::info!(
                        session_id = %ctx.session_id,
                        native_session_id = id,
                        "claude resume flag already supplied in extra args; operator value kept"
                    );
                    None
                } else {
                    Some(id.to_string())
                }
            }
            None => None,
        };
        let mut cmd = Command::new(&self.command);
        // Claude Code's print mode stops background tasks (workflows,
        // background agents) after its wait ceiling — 10 minutes by default —
        // and exits; the workflow then dies with the process. Keep the turn
        // open until its background work is done: wait indefinitely unless
        // the operator set a ceiling of their own.
        if std::env::var_os("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS").is_none() {
            cmd.env("CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", "0");
        }
        cmd.arg("-p").arg(prompt).args([
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
        ]);
        if let Some(mode) = permission_flag {
            cmd.args(["--permission-mode", mode]);
        }
        // The prompt's attachments sit outside the working directory (under
        // the runner's state directory); their directory is added to the
        // session's for the turn so the agent reads them without asking.
        for dir in crate::attachments::directories(&ctx.attachments) {
            cmd.arg("--add-dir").arg(&dir);
        }
        if let Some(model) = &model_flag {
            cmd.args(["--model", model]);
        }
        if let Some(effort) = &effort_flag {
            cmd.args(["--effort", effort]);
        }
        // How the CLI reaches the session's model (E-08): through the hub's
        // relay with the session's token, or — for a gateway this machine
        // reaches itself — the machine's own settings' key. A gateway the
        // machine is to reach itself but holds no key for leaves the CLI on
        // what the machine has. The launch is given as the process
        // environment and as a settings file: Claude Code applies its own
        // settings' `env` over what it inherited, and a machine's may point
        // elsewhere.
        let launch_settings = ctx.model_launch.as_ref().and_then(|launch| {
            match crate::model_launch::claude_env(launch, ctx.relay.as_ref()) {
                Some(env) => {
                    cmd.envs(&env);
                    let dir = self
                        .launch_settings_dir
                        .clone()
                        .unwrap_or_else(crate::model_launch::claude_settings_dir);
                    match crate::model_launch::ClaudeLaunchSettings::write(
                        &dir,
                        crate::model_launch::claude_settings_env(launch, &env),
                    ) {
                        Ok(settings) => Some(settings),
                        Err(err) => {
                            tracing::warn!(
                                session_id = %ctx.session_id,
                                error = %err,
                                "the launch settings file could not be written; claude gets the launch as its process environment only"
                            );
                            None
                        }
                    }
                }
                None if launch.claude.is_some() => {
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        "the session's gateway cannot be reached from this machine; claude runs on what it has"
                    );
                    None
                }
                None => None,
            }
        });
        if let Some(resume) = &resume_flag {
            cmd.args(["--resume", resume]);
        }
        // G-05: a bot's home chat is given its tools — this runner's MCP
        // bridge, started by the agent, calling the hub with the session's
        // own token. Without the config the turn still runs; it just has no
        // ledger and no peers.
        let bot_mcp = ctx.bot.as_ref().and_then(|bot| {
            let dir = self
                .launch_settings_dir
                .clone()
                .unwrap_or_else(crate::model_launch::claude_settings_dir);
            let home = ctx.cwd.as_deref().map(Path::new).unwrap_or_else(|| Path::new("."));
            match crate::bot_launch::hub_url().filter(|hub| !hub.is_empty()) {
                None => {
                    tracing::warn!(
                        session_id = %ctx.session_id,
                        "the hub's address is unknown; the bot's tools are not served this turn"
                    );
                    None
                }
                Some(hub) => match crate::bot_launch::BotMcpConfig::write(
                    &dir,
                    bot,
                    &ctx.session_id,
                    home,
                    hub,
                ) {
                    Ok(config) => {
                        cmd.arg("--mcp-config").arg(config.path());
                        cmd.args([
                            "--allowedTools",
                            &crate::bot_launch::allowed_tools().join(","),
                        ]);
                        for (key, value) in crate::bot_launch::agent_env(bot, &ctx.session_id) {
                            cmd.env(key, value);
                        }
                        Some(config)
                    }
                    Err(err) => {
                        tracing::warn!(
                            session_id = %ctx.session_id,
                            error = %err,
                            "the bot's MCP config could not be written; the turn runs without the bot's tools"
                        );
                        None
                    }
                },
            }
        });
        cmd.args(&self.extra_args);
        // Last, after the operator's args: the launch has the final word on
        // where the CLI's calls go.
        if let Some(settings) = &launch_settings {
            cmd.arg("--settings").arg(settings.path());
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Some(cwd) = &ctx.cwd {
            cmd.current_dir(cwd);
        }
        let mut child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                return ClaudeAttempt {
                    state,
                    cancelled: false,
                    exit_status: None,
                    lines_seen: 0,
                    spawn_error: Some(format!("failed to spawn claude ({}): {err}", self.command)),
                    capture_error: None,
                };
            }
        };
        let child_pid = child.id();
        ctx.register_child_named(child_pid, "claude");
        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = child.kill().await;
                ctx.unregister_child(child_pid);
                return ClaudeAttempt {
                    state,
                    cancelled: false,
                    exit_status: None,
                    lines_seen: 0,
                    spawn_error: None,
                    capture_error: Some("claude stdout was not captured".to_string()),
                };
            }
        };

        let mut reader = BufReader::new(stdout);
        let mut cancelled = false;
        let mut lines_seen = 0u64;
        let mut line_buf = String::new();
        loop {
            line_buf.clear();
            tokio::select! {
                _ = ctx.cancel.cancelled(), if !cancelled => {
                    cancelled = true;
                    let _ = child.kill().await;
                }
                res = reader.read_line(&mut line_buf) => {
                    match res {
                        Ok(0) => break,
                        Ok(_) => {
                            lines_seen += 1;
                            for ev in parse_claude_line(line_buf.trim(), &mut state) {
                                let _ = events.send(ev);
                            }
                            if let Some(native) = state.native_session_id.clone() {
                                events.set_native_session_id(native);
                            }
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "claude: stdout read error");
                            break;
                        }
                    }
                }
            }
        }
        if ctx.cancel.is_cancelled() {
            cancelled = true;
        }
        let exit_status = match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
            Ok(Ok(status)) => Some(status),
            _ => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                None
            }
        };
        ctx.unregister_child(child_pid);
        // The agent is gone: the file that held the session's token goes.
        drop(bot_mcp);
        ClaudeAttempt {
            state,
            cancelled,
            exit_status,
            lines_seen,
            spawn_error: None,
            capture_error: None,
        }
    }
}

#[async_trait]
impl AgentAdapter for ClaudeAdapter {
    fn name(&self) -> &'static str {
        "claude"
    }

    async fn run_turn(
        &self,
        ctx: TurnContext,
        prompt: String,
        events: mpsc::UnboundedSender<AdapterEvent>,
    ) -> AdapterOutcome {
        let events = crate::adapter::EventSink::new(events);
        // The conversation kept for the agent comes first, then its
        // attachments named by path, then the text.
        let prompt = crate::history::with_history(&prompt, &ctx.history);
        let prompt = crate::attachments::prompt_with_references(&prompt, &ctx.attachments, false);
        let resume_id = ctx
            .native_session_id
            .clone()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let mut attempt = self
            .run_claude_attempt(&ctx, &prompt, resume_id.as_deref(), &events)
            .await;
        if let Some(id) = resume_id.as_deref() {
            let failed_to_start = attempt.spawn_error.is_none()
                && attempt.capture_error.is_none()
                && !attempt.cancelled
                && attempt.lines_seen == 0
                && !attempt
                    .exit_status
                    .as_ref()
                    .map(|status| status.success())
                    .unwrap_or(false);
            if failed_to_start {
                tracing::warn!(
                    session_id = %ctx.session_id,
                    native_session_id = id,
                    "claude --resume produced no output and failed; retrying with a fresh session"
                );
                attempt = self.run_claude_attempt(&ctx, &prompt, None, &events).await;
            }
        }
        let ClaudeAttempt {
            mut state,
            cancelled,
            exit_status,
            spawn_error,
            capture_error,
            ..
        } = attempt;
        if let Some(message) = spawn_error.or(capture_error) {
            emit_error(&events, &ctx.turn_id, &message);
            return AdapterOutcome::failed(message);
        }

        flush_settlements(&mut state, &events);
        for event in flush_claude_turn(&mut state) {
            let _ = events.send(event);
        }

        if cancelled {
            return AdapterOutcome {
                outcome: "cancelled".into(),
                stop_reason: Some("cancelled".into()),
                num_turns: state.num_turns,
                error: None,
            };
        }

        match state.outcome.as_deref() {
            Some("failed") => AdapterOutcome {
                outcome: "failed".into(),
                stop_reason: state.stop_reason.clone(),
                num_turns: state.num_turns,
                error: Some(
                    state
                        .error
                        .clone()
                        .unwrap_or_else(|| "claude turn failed".to_string()),
                ),
            },
            Some(_) => AdapterOutcome {
                outcome: "completed".into(),
                stop_reason: state.stop_reason.clone(),
                num_turns: state.num_turns,
                error: None,
            },
            None => {
                let ok = exit_status.as_ref().map(|s| s.success()).unwrap_or(false);
                if ok {
                    AdapterOutcome {
                        outcome: "completed".into(),
                        stop_reason: state.stop_reason.clone(),
                        num_turns: state.num_turns,
                        error: None,
                    }
                } else {
                    let message = match &exit_status {
                        Some(status) => format!("claude exited with {status}"),
                        None => "claude did not exit cleanly".to_string(),
                    };
                    emit_error(&events, &ctx.turn_id, &message);
                    AdapterOutcome {
                        outcome: "failed".into(),
                        stop_reason: state.stop_reason.clone(),
                        num_turns: state.num_turns,
                        error: Some(message),
                    }
                }
            }
        }
    }
}

/// Serialize a JSON-RPC style result for tests / diagnostics.
pub fn result_json(outcome: &str, stop_reason: Option<&str>) -> Value {
    json!({"outcome": outcome, "stopReason": stop_reason})
}

#[cfg(test)]
mod context_tests {
    use super::call_context_tokens;
    use serde_json::json;

    #[test]
    fn a_call_is_its_uncached_input_plus_the_cache_it_read_or_wrote() {
        let usage = json!({"input_tokens": 12, "cache_read_input_tokens": 5, "cache_creation_input_tokens": 3});
        assert_eq!(call_context_tokens(Some(&usage)), Some(20));
    }

    #[test]
    fn a_fully_cached_call_still_has_a_context() {
        // A fully cached call reports an uncached input of about a hundred
        // tokens; on its own that reads as an almost empty context.
        let usage = json!({"input_tokens": 0, "cache_read_input_tokens": 40_000, "cache_creation_input_tokens": 0});
        assert_eq!(call_context_tokens(Some(&usage)), Some(40_000));
    }

    #[test]
    fn a_call_whose_every_figure_is_zero_measured_nothing() {
        // Migrated assistant rows carry usage {0, 0, 0, 0}; attached as a
        // measurement, the last one made the status bar read "0% · 0 / 960k".
        let usage = json!({"input_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0});
        assert_eq!(call_context_tokens(Some(&usage)), None);
        assert_eq!(call_context_tokens(Some(&json!("12"))), None);
        assert_eq!(call_context_tokens(None), None);
    }
}
