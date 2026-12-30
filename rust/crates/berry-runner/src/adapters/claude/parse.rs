//! Pure stream-json parsing for the Claude Code adapter (A-16 module split).
//!
//! Extracted from `adapters/claude/mod.rs`: the per-turn parse state
//! (`ClaudeTurnState`), line parser (`parse_claude_line` /
//! `parse_claude_line_at`), turn flush, usage-baseline math, and the
//! subagent/init/task helpers. `mod.rs` re-exports the public surface.

#![allow(unused_imports)]

use super::*;
use crate::adapter::{AdapterEvent, EventSink};
use crate::background::BackgroundState;
use crate::claude_interactions::*;
use crate::compaction::CompactionState;
use crate::diag::DiagState;
use crate::goal::GoalState;
use crate::permission::{PermissionBroker, PermissionDecision};
use crate::question::{QuestionBroker, QuestionDecision};
use crate::subagent::SubagentState;
use crate::workflow::WorkflowState;
use berry_protocol::{
    BackgroundTaskRecord, BerryEventPayload, Channel, ErrorRecord, GoalRecord, GoalStatus,
    ModelUsageRecord, PermissionOption, PermissionRequestRecord, PlanEntry, PlanRecord,
    QuestionRecord, StreamRef, SubagentRecord, ToolCallRecord, ToolKind, ToolStatus, UsageRecord,
    WorkflowRecord,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

/// A `result` the CLI prints before taking the prompt it was given: a queued
/// background notification answered with nothing (`num_turns: 0`). It must
/// not set the turn's outcome or start a real result's close.
pub(crate) fn result_is_preliminary(value: &Value) -> bool {
    let is_error = value
        .get("is_error")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || value
            .get("subtype")
            .and_then(Value::as_str)
            .is_some_and(|s| s.starts_with("error"))
        || value.get("error").is_some_and(|v| !v.is_null());
    !is_error && value.get("num_turns").and_then(Value::as_u64) == Some(0)
}

/// Claude's result counters that accumulate over a native session (and across
/// processes on `--resume`): `total_cost_usd`, `duration_api_ms` and
/// `modelUsage`. The totals already reported are kept here so each result is
/// emitted (and stored) as the difference — never as the whole session's
/// total (MF-04).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeUsageBaseline {
    #[serde(default)]
    pub native_session_id: Option<String>,
    /// USD × 1e6: whole micro-dollars keep the persisted value exact.
    #[serde(default)]
    pub cost_micros: i64,
    #[serde(default)]
    pub duration_api_ms: i64,
    #[serde(default)]
    pub models: std::collections::BTreeMap<String, ClaudeModelBaseline>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeModelBaseline {
    #[serde(default)]
    pub input_tokens: i64,
    #[serde(default)]
    pub output_tokens: i64,
    #[serde(default)]
    pub cache_read_tokens: i64,
    #[serde(default)]
    pub cache_creation_tokens: i64,
    #[serde(default)]
    pub thought_tokens: i64,
    #[serde(default)]
    pub cost_micros: i64,
}

pub(crate) fn micros(usd: Option<f64>) -> Option<i64> {
    usd.map(|value| (value * 1_000_000.0).round() as i64)
}

pub(crate) fn model_baselines(
    models: &[berry_protocol::ModelUsageRecord],
) -> std::collections::BTreeMap<String, ClaudeModelBaseline> {
    models
        .iter()
        .map(|entry| {
            (
                entry.model.clone(),
                ClaudeModelBaseline {
                    input_tokens: entry.input_tokens,
                    output_tokens: entry.output_tokens,
                    cache_read_tokens: entry.cache_read_tokens.unwrap_or(0),
                    cache_creation_tokens: entry.cache_creation_tokens.unwrap_or(0),
                    thought_tokens: entry.thought_tokens.unwrap_or(0),
                    cost_micros: micros(entry.cost_usd).unwrap_or(0),
                },
            )
        })
        .collect()
}

/// Per-model difference between a cumulative `modelUsage` and the baseline:
/// the per-result usage when the CLI does not send
/// `model_usage_since_last_result`.
pub(crate) fn diff_model_usage(
    cumulative: &[berry_protocol::ModelUsageRecord],
    baseline: &std::collections::BTreeMap<String, ClaudeModelBaseline>,
) -> Vec<berry_protocol::ModelUsageRecord> {
    let mut out = Vec::new();
    for entry in cumulative {
        let prior = baseline.get(&entry.model);
        let diff = |now: i64, was: i64| (now - was).max(0);
        let input_tokens = diff(
            entry.input_tokens,
            prior.map(|p| p.input_tokens).unwrap_or(0),
        );
        let output_tokens = diff(
            entry.output_tokens,
            prior.map(|p| p.output_tokens).unwrap_or(0),
        );
        let cache_read_tokens = diff(
            entry.cache_read_tokens.unwrap_or(0),
            prior.map(|p| p.cache_read_tokens).unwrap_or(0),
        );
        let cache_creation_tokens = diff(
            entry.cache_creation_tokens.unwrap_or(0),
            prior.map(|p| p.cache_creation_tokens).unwrap_or(0),
        );
        let thought_tokens = diff(
            entry.thought_tokens.unwrap_or(0),
            prior.map(|p| p.thought_tokens).unwrap_or(0),
        );
        let cost_micros = diff(
            micros(entry.cost_usd).unwrap_or(0),
            prior.map(|p| p.cost_micros).unwrap_or(0),
        );
        if input_tokens == 0
            && output_tokens == 0
            && cache_read_tokens == 0
            && cache_creation_tokens == 0
            && thought_tokens == 0
            && cost_micros == 0
        {
            continue;
        }
        out.push(berry_protocol::ModelUsageRecord {
            model: entry.model.clone(),
            input_tokens,
            output_tokens,
            thought_tokens: Some(thought_tokens),
            cache_read_tokens: Some(cache_read_tokens),
            cache_creation_tokens: Some(cache_creation_tokens),
            cost_usd: Some(cost_micros as f64 / 1_000_000.0),
            context_window: entry.context_window,
            max_output_tokens: entry.max_output_tokens,
            web_search_requests: entry.web_search_requests,
            provider: entry.provider.clone(),
        });
    }
    out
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
    /// Whether thinking text of the current message was streamed as deltas.
    pub thinking_streamed: bool,
    pub thinking_settled: bool,
    /// 1-based assistant-message index inside the turn; each assistant message
    /// gets its own text/thinking stream and settled row.
    pub message_index: u32,
    /// Native `message.id` of the assistant message being streamed.
    pub current_message_id: Option<String>,
    /// Model named by the last `message_start` / `assistant` line.
    pub model: Option<String>,
    /// Stop reason captured from `message_delta`.
    pub message_stop_reason: Option<String>,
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
    /// The cumulative totals already reported for this native session; a
    /// result's cost/duration are reported as the difference from it.
    pub usage_baseline: ClaudeUsageBaseline,
    /// Set when a result advanced the baseline; the read loop writes it into
    /// the persisted adapter scratch.
    pub usage_baseline_dirty: bool,
    /// Id of the error this turn already reported: the `result` that follows
    /// an API-error message updates that one entry instead of adding a
    /// second (MF-08).
    pub last_error_id: Option<String>,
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
pub(crate) fn call_context_tokens(usage: Option<&Value>) -> Option<i64> {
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
            message_index: 1,
            ..Default::default()
        }
    }

    /// Background work the CLI process is still running after its `result`:
    /// background tasks, workflow agents, subagents. The process must live
    /// until this drains — the post-result exit timers wait for it.
    pub fn has_live_background_work(&self) -> bool {
        self.background.has_live()
            || !self.subagents.active.is_empty()
            || self
                .workflow
                .active
                .values()
                .any(|record| matches!(record.status.as_str(), "running" | "backgrounded"))
    }

    fn text_stream_id(&self) -> String {
        if self.message_index <= 1 {
            format!("msg-{}", self.turn_id)
        } else {
            format!("msg-{}-{}", self.turn_id, self.message_index)
        }
    }

    fn thinking_stream_id(&self) -> String {
        if self.message_index <= 1 {
            format!("think-{}", self.turn_id)
        } else {
            format!("think-{}-{}", self.turn_id, self.message_index)
        }
    }

    fn text_stream(&self) -> StreamRef {
        StreamRef::text(self.text_stream_id())
    }

    fn thinking_stream(&self) -> StreamRef {
        StreamRef::reasoning(self.thinking_stream_id())
    }

    /// Settle the current assistant message's text and thinking streams (if
    /// any) and emit the corresponding `*.settled` events.
    pub(crate) fn settle_current_message(&mut self, out: &mut Vec<AdapterEvent>) {
        if !self.text.is_empty() && !self.text_settled {
            self.text_settled = true;
            let id = self.text_stream_id();
            out.push(
                AdapterEvent::new(BerryEventPayload::MessageSettled {
                    stream: self.text_stream(),
                    item_id: Some(id.clone()),
                    final_text: self.text.clone(),
                    supersedes_stream_id: None,
                })
                .with_item(id),
            );
        }
        if !self.thinking.is_empty() && !self.thinking_settled {
            self.thinking_settled = true;
            let id = self.thinking_stream_id();
            out.push(
                AdapterEvent::new(BerryEventPayload::ThinkingSettled {
                    stream: self.thinking_stream(),
                    item_id: Some(id.clone()),
                    final_text: self.thinking.clone(),
                    supersedes_stream_id: None,
                })
                .with_item(id),
            );
        }
    }

    /// Close the current assistant message and prepare the next stream.
    fn begin_new_message(&mut self, out: &mut Vec<AdapterEvent>) {
        self.settle_current_message(out);
        let had_any = !self.text.is_empty()
            || !self.thinking.is_empty()
            || self.current_message_id.is_some()
            || self.text_settled
            || self.thinking_settled;
        if had_any {
            self.message_index += 1;
        }
        self.text.clear();
        self.thinking.clear();
        self.text_streamed = false;
        self.text_settled = false;
        self.thinking_streamed = false;
        self.thinking_settled = false;
        self.current_message_id = None;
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

pub(crate) fn str_at<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

pub(crate) fn sidechain_parent_id(value: &Value) -> Option<String> {
    value
        .get("parent_tool_use_id")
        .or_else(|| value.get("parentToolUseId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

pub(crate) fn claude_tool_result_text(content: &Value) -> Option<String> {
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

pub(crate) fn claude_plan_id(state: &ClaudeTurnState) -> String {
    format!("claude-plan-{}", state.turn_id)
}

pub(crate) fn claude_todo_plan_events(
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
                        ..Default::default()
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
                        ..Default::default()
                    },
                })
                .with_item(plan_id),
            ]
        }
        _ => vec![],
    }
}

pub(crate) fn claude_tool_has_background_meta(input: &Value) -> bool {
    input
        .get("run_in_background")
        .or_else(|| input.get("runInBackground"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

pub(crate) fn parse_claude_model_usage(value: Option<&Value>) -> Vec<ModelUsageRecord> {
    let Some(by_model) = value.and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (model, raw) in by_model {
        let Some(entry) = raw.as_object() else {
            continue;
        };
        let number = |key: &str| entry.get(key).and_then(Value::as_i64);
        out.push(ModelUsageRecord {
            model: model.clone(),
            input_tokens: number("inputTokens").unwrap_or(0),
            output_tokens: number("outputTokens").unwrap_or(0),
            thought_tokens: number("thinkingTokens"),
            cache_read_tokens: number("cacheReadInputTokens"),
            cache_creation_tokens: number("cacheCreationInputTokens"),
            cost_usd: entry.get("costUSD").and_then(Value::as_f64),
            context_window: number("contextWindow"),
            max_output_tokens: number("maxOutputTokens"),
            web_search_requests: number("webSearchRequests"),
            provider: entry
                .get("provider")
                .and_then(Value::as_str)
                .map(String::from),
        });
    }
    out.sort_by(|a, b| a.model.cmp(&b.model));
    out
}

pub(crate) fn classify_claude_result_error(message: &str, code: Option<&str>) -> &'static str {
    match code {
        Some("error_max_turns") | Some("max_turns") => "max_turns",
        Some("error_max_budget_usd") | Some("max_budget") => "max_budget",
        Some("error_max_structured_output_retries") => "structured_output",
        Some("error_during_execution") => "execution_error",
        Some("prompt_too_long") => "context_length",
        other => crate::diag::classify_error_kind(message, other),
    }
}

/// The provider's words inside a Claude synthetic API-error message: the
/// content text block ("Prompt is too long ..."), else the error string.
pub(crate) fn claude_synthetic_error_text(frame: &Value) -> String {
    if let Some(text) = frame
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .and_then(|blocks| {
            blocks.iter().find_map(|block| {
                (str_at(block, "type") == Some("text"))
                    .then(|| str_at(block, "text"))
                    .flatten()
                    .map(String::from)
            })
        })
        .filter(|text| !text.trim().is_empty())
    {
        return text;
    }
    frame
        .get("error")
        .and_then(|error| {
            error.as_str().map(String::from).or_else(|| {
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(String::from)
            })
        })
        .unwrap_or_else(|| "Claude API error".to_string())
}

pub(crate) enum ClaudeQuestionWait {
    Decision(Result<crate::question::QuestionDecision, tokio::sync::oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

/// Wait for the person's answer to a Claude `AskUserQuestion` and hand the
/// picks back over the control channel. Mirrors the ACP question wait: the
/// broker is registered before the event so a fast answer cannot race it.
pub(crate) fn spawn_claude_question(
    request: ClaudeToolPermissionRequest,
    ctx: &TurnContext,
    events: crate::adapter::EventSink,
    stdin: Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
    cancel: tokio_util::sync::CancellationToken,
) -> tokio::task::JoinHandle<()> {
    let session_id = ctx.session_id.clone();
    let turn_id = ctx.turn_id.clone();
    let native_request_id = request.request_id.clone();
    let internal_id = format!("q-{native_request_id}");
    let record = build_claude_question_record(&internal_id, &session_id, &turn_id, &request);
    let broker = ctx.questions.clone();
    let timeout = crate::acp::question_timeout_from_env();
    tokio::spawn(async move {
        let input = request.input.clone();
        let Some(broker) = broker else {
            // No broker wired (a bare TurnRunner without a hub): say the
            // question then cancel it instead of hanging the agent.
            let _ = events.send(
                AdapterEvent::new(BerryEventPayload::QuestionRequested { question: record })
                    .with_item(internal_id.clone())
                    .with_channel(Channel::Control)
                    .with_native_type("control_request/can_use_tool"),
            );
            let _ = events.send(
                AdapterEvent::new(BerryEventPayload::QuestionCancelled {
                    request_id: internal_id,
                    reason: Some("unavailable".to_string()),
                })
                .with_channel(Channel::Control),
            );
            write_claude_control_response(
                &stdin,
                &native_request_id,
                claude_deny_response("The user did not answer the question"),
            )
            .await;
            return;
        };
        let registration = broker
            .register(session_id.clone(), internal_id.clone())
            .await;
        let _ = events.send(
            AdapterEvent::new(BerryEventPayload::QuestionRequested { question: record })
                .with_item(internal_id.clone())
                .with_channel(Channel::Control)
                .with_native_type("control_request/can_use_tool"),
        );
        let outcome = tokio::select! {
            biased;
            res = registration.receiver => ClaudeQuestionWait::Decision(res),
            _ = cancel.cancelled() => ClaudeQuestionWait::Cancelled,
            _ = tokio::time::sleep(timeout) => ClaudeQuestionWait::Timeout,
        };
        match outcome {
            ClaudeQuestionWait::Decision(Ok(decision)) => match decision.answers {
                Some(answers) => {
                    let updated = claude_question_updated_input(&input, &answers);
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::QuestionResolved {
                            request_id: internal_id,
                            answers: Some(answers),
                        })
                        .with_channel(Channel::Control),
                    );
                    write_claude_control_response(
                        &stdin,
                        &native_request_id,
                        claude_allow_response(&updated, None),
                    )
                    .await;
                }
                None => {
                    deny_claude_question(
                        &broker,
                        &session_id,
                        &internal_id,
                        registration.generation,
                        &events,
                        "declined",
                        &stdin,
                        &native_request_id,
                    )
                    .await;
                }
            },
            ClaudeQuestionWait::Decision(Err(_)) => {
                deny_claude_question(
                    &broker,
                    &session_id,
                    &internal_id,
                    registration.generation,
                    &events,
                    "cancelled",
                    &stdin,
                    &native_request_id,
                )
                .await;
            }
            ClaudeQuestionWait::Cancelled => {
                deny_claude_question(
                    &broker,
                    &session_id,
                    &internal_id,
                    registration.generation,
                    &events,
                    "cancelled",
                    &stdin,
                    &native_request_id,
                )
                .await;
            }
            ClaudeQuestionWait::Timeout => {
                deny_claude_question(
                    &broker,
                    &session_id,
                    &internal_id,
                    registration.generation,
                    &events,
                    "timeout",
                    &stdin,
                    &native_request_id,
                )
                .await;
            }
        }
    })
}

pub(crate) enum ClaudePermissionWait {
    Decision(Result<crate::permission::PermissionDecision, tokio::sync::oneshot::error::RecvError>),
    Cancelled,
    Timeout,
}

pub(crate) fn spawn_claude_permission(
    request: ClaudeToolPermissionRequest,
    ctx: &TurnContext,
    events: crate::adapter::EventSink,
    stdin: Arc<tokio::sync::Mutex<tokio::process::ChildStdin>>,
    cancel: tokio_util::sync::CancellationToken,
    mode: crate::config::PermissionMode,
) -> tokio::task::JoinHandle<()> {
    // A question is answered, not approved: it never rides the permission
    // rules, so an "always allow" cannot skip the asking.
    if is_ask_user_question(&request.tool_name) {
        return spawn_claude_question(request, ctx, events, stdin, cancel);
    }
    let session_id = ctx.session_id.clone();
    let turn_id = ctx.turn_id.clone();
    let rule_cwd = ctx.cwd.clone();
    let rule_mode = ctx.session_config.permission_mode.clone();
    let native_request_id = request.request_id.clone();
    let internal_id = format!("perm-{native_request_id}");
    let record = build_claude_permission_record(&internal_id, &session_id, &turn_id, &request);
    let broker = ctx.permissions.clone();
    let turn_cancel = ctx.cancel.clone();
    tokio::spawn(async move {
        let input = if request.input.is_object() {
            request.input.clone()
        } else {
            json!({})
        };
        // Only tool-scoped `addRules` ride back with an "allow always"; a
        // session-wide suggestion (setMode / addDirectories / removeRules)
        // stays in the record and is never applied behind the person's back.
        let split = split_claude_permission_suggestions(
            request.permission_suggestions.as_ref(),
            &request.tool_name,
        );
        let safe_suggestions: Option<Value> = if split.safe.is_empty() {
            None
        } else {
            Some(Value::Array(split.safe.clone()))
        };
        let deny_result = claude_deny_response("The user denied this tool call");
        let Some(broker) = broker else {
            let _ = events.send(
                AdapterEvent::new(BerryEventPayload::PermissionRequested { request: record })
                    .with_channel(Channel::Control)
                    .with_native_type("control_request/can_use_tool"),
            );
            let _ = events.send(
                AdapterEvent::new(BerryEventPayload::PermissionCancelled {
                    request_id: internal_id,
                    reason: Some("unavailable".to_string()),
                })
                .with_channel(Channel::Control),
            );
            write_claude_control_response(&stdin, &native_request_id, deny_result).await;
            return;
        };
        // An "always allow" the person gave this session earlier answers it,
        // unless the sensitive-path valve guards it: said as resolved by the
        // rule, and not asked at all.
        if broker.rule_allows_with(
            &session_id,
            &crate::permission_rules::PermissionRuleContext {
                cwd: rule_cwd.as_deref(),
                mode: rule_mode.as_deref(),
            },
            Some(&request.tool_name),
            Some(&request.input),
        ) {
            let _ = events.send(
                AdapterEvent::new(BerryEventPayload::PermissionResolved {
                    request_id: internal_id,
                    option_id: Some("allow_once".to_string()),
                    outcome: "selected".to_string(),
                    resolved_by: Some("rule".to_string()),
                })
                .with_channel(Channel::Control)
                .with_native_type("control_request/can_use_tool"),
            );
            write_claude_control_response(
                &stdin,
                &native_request_id,
                claude_allow_response(&input, None),
            )
            .await;
            return;
        }
        // Runner `--permissions auto` (as the ACP adapter does): a plain ask
        // is answered by the runner itself, said as resolved by runner_auto —
        // a sensitive path still goes to the person.
        if mode == crate::config::PermissionMode::Auto
            && !crate::permission_rules::subject_of(Some(&request.tool_name), Some(&request.input))
                .sensitive_with(rule_cwd.as_deref())
        {
            let _ = events.send(
                AdapterEvent::new(BerryEventPayload::PermissionRequested { request: record })
                    .with_channel(Channel::Control)
                    .with_native_type("control_request/can_use_tool"),
            );
            let _ = events.send(
                AdapterEvent::new(BerryEventPayload::PermissionResolved {
                    request_id: internal_id,
                    option_id: Some("allow_once".to_string()),
                    outcome: "selected".to_string(),
                    resolved_by: Some("runner_auto".to_string()),
                })
                .with_channel(Channel::Control)
                .with_native_type("control_request/can_use_tool"),
            );
            write_claude_control_response(
                &stdin,
                &native_request_id,
                claude_allow_response(&input, None),
            )
            .await;
            return;
        }
        let registration = broker
            .register(session_id.clone(), internal_id.clone())
            .await;
        let _ = events.send(
            AdapterEvent::new(BerryEventPayload::PermissionRequested { request: record })
                .with_channel(Channel::Control)
                .with_native_type("control_request/can_use_tool"),
        );
        let outcome = tokio::select! {
            biased;
            res = registration.receiver => ClaudePermissionWait::Decision(res),
            _ = cancel.cancelled() => ClaudePermissionWait::Cancelled,
            _ = tokio::time::sleep(Duration::from_secs(300)) => ClaudePermissionWait::Timeout,
        };
        match outcome {
            ClaudePermissionWait::Decision(Ok(decision)) => {
                // The old web's abort sends `optionId: null` with
                // `payload: {decision: "abort"}`: the turn stops, it is not a
                // plain deny the agent would walk past.
                let abort = decision
                    .payload
                    .as_ref()
                    .and_then(|payload| payload.get("decision"))
                    .and_then(Value::as_str)
                    .is_some_and(|value| matches!(value, "abort" | "cancel"));
                let option = decision.option_id.clone().unwrap_or_else(|| {
                    if abort {
                        "cancel".to_string()
                    } else {
                        "reject_once".to_string()
                    }
                });
                if matches!(
                    option.as_str(),
                    "allow_once" | "allow_always" | "allow" | "accept"
                ) {
                    let result = if option == "allow_always" {
                        // Claude forgets its rules with the process (one per
                        // turn); the runner keeps what "always" meant.
                        broker.record_rule_with(
                            &session_id,
                            &crate::permission_rules::PermissionRuleContext {
                                cwd: rule_cwd.as_deref(),
                                mode: rule_mode.as_deref(),
                            },
                            Some(&request.tool_name),
                            Some(&request.input),
                        );
                        claude_allow_response(&input, safe_suggestions.as_ref())
                    } else {
                        claude_allow_response(&input, None)
                    };
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::PermissionResolved {
                            request_id: internal_id,
                            option_id: Some(option),
                            outcome: "selected".to_string(),
                            resolved_by: Some("client".to_string()),
                        })
                        .with_channel(Channel::Control),
                    );
                    write_claude_control_response(&stdin, &native_request_id, result).await;
                } else if matches!(option.as_str(), "reject_once" | "deny" | "reject") {
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::PermissionResolved {
                            request_id: internal_id,
                            option_id: Some(option),
                            outcome: "denied".to_string(),
                            resolved_by: Some("client".to_string()),
                        })
                        .with_channel(Channel::Control),
                    );
                    write_claude_control_response(&stdin, &native_request_id, deny_result).await;
                } else {
                    let _ = events.send(
                        AdapterEvent::new(BerryEventPayload::PermissionCancelled {
                            request_id: internal_id,
                            reason: Some("cancelled".to_string()),
                        })
                        .with_channel(Channel::Control),
                    );
                    write_claude_control_response(&stdin, &native_request_id, deny_result).await;
                }
                if abort {
                    turn_cancel.cancel();
                }
            }
            ClaudePermissionWait::Decision(Err(_)) => {
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::PermissionCancelled {
                        request_id: internal_id,
                        reason: Some("cancelled".to_string()),
                    })
                    .with_channel(Channel::Control),
                );
                write_claude_control_response(&stdin, &native_request_id, deny_result).await;
            }
            ClaudePermissionWait::Cancelled => {
                broker
                    .cancel_registration(&session_id, &internal_id, registration.generation)
                    .await;
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::PermissionCancelled {
                        request_id: internal_id,
                        reason: Some("cancelled".to_string()),
                    })
                    .with_channel(Channel::Control),
                );
                write_claude_control_response(&stdin, &native_request_id, deny_result).await;
            }
            ClaudePermissionWait::Timeout => {
                broker
                    .cancel_registration(&session_id, &internal_id, registration.generation)
                    .await;
                let _ = events.send(
                    AdapterEvent::new(BerryEventPayload::PermissionCancelled {
                        request_id: internal_id,
                        reason: Some("timeout".to_string()),
                    })
                    .with_channel(Channel::Control),
                );
                write_claude_control_response(&stdin, &native_request_id, deny_result).await;
            }
        }
    })
}

pub(crate) fn claude_string_list(value: &Value, keys: &[&str]) -> Vec<String> {
    let Some(items) = keys
        .iter()
        .find_map(|key| value.get(*key))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            item.as_str()
                .map(String::from)
                .or_else(|| str_at(item, "name").map(String::from))
                .or_else(|| str_at(item, "id").map(String::from))
        })
        .filter(|s| !s.trim().is_empty())
        .collect()
}

pub(crate) fn claude_init_events(value: &Value) -> Vec<AdapterEvent> {
    let mut out = Vec::new();
    let mut config = SessionConfigRecord {
        reason: Some("init".to_string()),
        ..Default::default()
    };
    let mut has_config = false;
    macro_rules! take_str {
        ($key:expr, $slot:expr) => {
            if let Some(text) = str_at(value, $key).filter(|s| !s.trim().is_empty()) {
                $slot = Some(text.to_string());
                has_config = true;
            }
        };
    }
    take_str!("model", config.model);
    take_str!("permissionMode", config.permission_mode);
    take_str!("cwd", config.cwd);
    take_str!("output_style", config.output_style);
    take_str!("claude_code_version", config.native_version);
    if let Some(text) = str_at(value, "apiKeySource")
        .or_else(|| str_at(value, "api_key_source"))
        .filter(|s| !s.trim().is_empty())
    {
        config.api_key_source = Some(text.to_string());
        has_config = true;
    }
    take_str!("fast_mode_state", config.fast_mode_state);
    if has_config {
        out.push(
            AdapterEvent::new(BerryEventPayload::SessionConfigChanged {
                config: config.clone(),
            })
            .with_native_type("system/init"),
        );
    }
    if let Some(mode) = config.permission_mode.clone() {
        out.push(
            AdapterEvent::new(BerryEventPayload::SessionModeChanged {
                mode: None,
                permission_mode: Some(mode),
                interaction_mode: None,
            })
            .with_native_type("system/init"),
        );
    }
    let mut catalog = SessionCatalogRecord::default();
    for name in claude_string_list(value, &["slash_commands", "slashCommands"]) {
        catalog.commands.push(SessionCommandRecord {
            name,
            description: None,
            kind: Some("slash_command".to_string()),
            argument_hint: None,
        });
    }
    catalog.tools = claude_string_list(value, &["tools"]);
    catalog.skills = claude_string_list(value, &["skills"]);
    catalog.agents = claude_string_list(value, &["agents"]);
    catalog.models = claude_string_list(value, &["models"]);
    if let Some(servers) = value.get("mcp_servers").or_else(|| value.get("mcpServers")) {
        match servers {
            Value::Array(items) => catalog.mcp_servers = items.clone(),
            Value::Object(map) => {
                catalog.mcp_servers = map
                    .iter()
                    .map(|(name, cfg)| json!({ "name": name, "config": cfg }))
                    .collect();
            }
            _ => {}
        }
    }
    if !catalog.commands.is_empty()
        || !catalog.tools.is_empty()
        || !catalog.skills.is_empty()
        || !catalog.agents.is_empty()
        || !catalog.models.is_empty()
        || !catalog.mcp_servers.is_empty()
    {
        out.push(
            AdapterEvent::new(BerryEventPayload::SessionCommandsChanged { catalog })
                .with_native_type("system/init"),
        );
    }
    out
}

/// Mirror Claude `task_*` frames whose task is an agent/subagent onto the
/// unified `subagent.*` lifecycle (background tasks still get `background.*`).
pub(crate) fn claude_task_subagent_events(
    state: &mut ClaudeTurnState,
    kind: &str,
    value: &Value,
    now_ms: i64,
) -> Vec<AdapterEvent> {
    let task_type = str_at(value, "task_type")
        .or_else(|| str_at(value, "taskType"))
        .unwrap_or("");
    let Some(task_id) = str_at(value, "task_id")
        .or_else(|| str_at(value, "taskId"))
        .map(String::from)
    else {
        return Vec::new();
    };
    let is_agent_task = matches!(
        task_type,
        "local_agent" | "local_workflow" | "remote_agent" | "teammate"
    ) || state.subagents.active.contains_key(&task_id);
    if !is_agent_task {
        return Vec::new();
    }
    match kind {
        "task_started" => {
            if state.subagents.active.contains_key(&task_id) {
                return Vec::new();
            }
            let title = str_at(value, "description")
                .or_else(|| str_at(value, "summary"))
                .or_else(|| str_at(value, "prompt"))
                .map(String::from)
                .or_else(|| Some("Agent".to_string()));
            let record = berry_protocol::SubagentRecord {
                agent_id: task_id.clone(),
                parent_agent_id: None,
                session_id: state.session_id.clone(),
                turn_id: Some(state.turn_id.clone()),
                origin: Some("provider_native".to_string()),
                driver: Some("claude".to_string()),
                title,
                prompt: str_at(value, "prompt").map(String::from),
                agent_type: Some(task_type.to_string()),
                status: "running".to_string(),
                tool_call_id: str_at(value, "tool_use_id")
                    .or_else(|| str_at(value, "toolUseId"))
                    .map(String::from),
                started_at: Some(now_ms),
                provenance: Some("provider_event".to_string()),
                confidence: Some("strong".to_string()),
                ..Default::default()
            };
            state.subagents.start_record(record)
        }
        "task_progress" | "task_updated" => {
            let Some(mut record) = state.subagents.active.get(&task_id).cloned() else {
                return Vec::new();
            };
            let mut changed = false;
            if let Some(last) = value
                .get("last_tool_name")
                .or_else(|| value.get("lastToolName"))
                .and_then(Value::as_str)
            {
                record.progress = Some(format!("last tool: {last}"));
                changed = true;
            }
            if let Some(summary) = value
                .get("summary")
                .or_else(|| value.get("description"))
                .and_then(Value::as_str)
            {
                record.progress = Some(summary.to_string());
                changed = true;
            }
            if let Some(status) = value
                .get("status")
                .or_else(|| value.get("patch").and_then(|p| p.get("status")))
                .and_then(Value::as_str)
                .map(|s| s.to_ascii_lowercase())
                .filter(|s| !s.is_empty())
            {
                record.status = match status.as_str() {
                    "completed" | "complete" | "done" => "completed".to_string(),
                    "failed" | "error" => "failed".to_string(),
                    "cancelled" | "canceled" | "killed" => "cancelled".to_string(),
                    _ => "running".to_string(),
                };
                changed = true;
            }
            if changed {
                state.subagents.updated(record)
            } else {
                Vec::new()
            }
        }
        "task_notification" => {
            let status = str_at(value, "status")
                .or_else(|| str_at(value, "outcome"))
                .unwrap_or("completed")
                .to_ascii_lowercase();
            if matches!(
                status.as_str(),
                "cancelled" | "canceled" | "killed" | "stopped"
            ) {
                return state.subagents.on_cancelled(&task_id, Some(&status));
            }
            let is_error = matches!(status.as_str(), "failed" | "error");
            let result = str_at(value, "summary")
                .or_else(|| str_at(value, "result"))
                .map(String::from);
            state
                .subagents
                .finish_by_id(&task_id, result.as_deref(), is_error)
        }
        _ => Vec::new(),
    }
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
                    out.extend(claude_init_events(&value));
                }
                "status" | "compact_boundary" | "microcompact_boundary" => {
                    if let Some(mode) = str_at(&value, "permissionMode")
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        out.push(
                            AdapterEvent::new(BerryEventPayload::SessionModeChanged {
                                mode: None,
                                permission_mode: Some(mode.to_string()),
                                interaction_mode: None,
                            })
                            .with_native_type("system/status"),
                        );
                    }
                    if subtype == "microcompact_boundary" {
                        let id = format!("claude-microcompact-{}", state.turn_id);
                        let meta = value.get("compact_metadata");
                        let pre = meta
                            .and_then(|m| m.get("pre_tokens").or_else(|| m.get("preTokens")))
                            .and_then(Value::as_i64);
                        let post = meta
                            .and_then(|m| m.get("post_tokens").or_else(|| m.get("postTokens")))
                            .and_then(Value::as_i64);
                        out.push(
                            AdapterEvent::new(BerryEventPayload::CompactionCompleted {
                                compaction_id: Some(id.clone()),
                                tokens_before: pre,
                                tokens_after: post,
                                trigger: Some("micro".to_string()),
                                duration_ms: None,
                            })
                            .with_item(id)
                            .with_native_type("system/microcompact_boundary"),
                        );
                    } else {
                        out.extend(
                            state
                                .compaction
                                .claude_system(&value, &state.turn_id, now_ms),
                        );
                    }
                }
                "api_error" => {
                    out.extend(state.diag.claude_api_error(&value, &state.turn_id));
                }
                "api_retry" => {
                    out.extend(state.diag.claude_api_retry(&value, &state.turn_id));
                }
                "background_tasks_changed" => {
                    if let Some(tasks) = crate::background::parse_claude_background_tasks(&value) {
                        out.extend(state.background.snapshot(tasks));
                    }
                }
                "task_started" | "task_progress" | "task_updated" | "task_notification" => {
                    let events = state
                        .background
                        .handle_claude_task_frame(subtype, &value, now_ms);
                    out.extend(events);
                    out.extend(claude_workflow_task_finished(
                        state, subtype, &value, now_ms,
                    ));
                    out.extend(claude_task_subagent_events(state, subtype, &value, now_ms));
                }
                "thinking_tokens" => {
                    if let Some(tokens) = value
                        .get("estimated_tokens")
                        .or_else(|| value.get("estimatedTokens"))
                        .and_then(Value::as_i64)
                    {
                        let delta = value
                            .get("estimated_tokens_delta")
                            .or_else(|| value.get("estimatedTokensDelta"))
                            .and_then(Value::as_i64);
                        out.push(
                            AdapterEvent::new(BerryEventPayload::UsageThinking {
                                tokens,
                                delta,
                                model: state.model.clone(),
                            })
                            .with_native_type("system/thinking_tokens"),
                        );
                    }
                }
                "permission_denied" => {
                    let message = str_at(&value, "message")
                        .or_else(|| str_at(&value, "reason"))
                        .unwrap_or("permission denied")
                        .to_string();
                    out.push(
                        AdapterEvent::new(BerryEventPayload::Notice {
                            severity: Some("warning".to_string()),
                            title: None,
                            description: None,
                            message: Some(message),
                            code: Some("permission_denied".to_string()),
                            source: Some("claude".to_string()),
                            data: Some(value.clone()),
                            in_transcript: None,
                        })
                        .with_native_type("system/permission_denied"),
                    );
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
                    // A new API message begins: settle the previous assistant
                    // message and start fresh per-message streams.
                    Some("message_start") => {
                        let new_id = event
                            .get("message")
                            .and_then(|m| m.get("id"))
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(String::from);
                        let changed = match (&state.current_message_id, &new_id) {
                            (Some(current), Some(next)) => current != next,
                            (None, _) => {
                                !state.text.is_empty()
                                    || !state.thinking.is_empty()
                                    || state.text_settled
                                    || state.thinking_settled
                            }
                            _ => false,
                        };
                        if changed {
                            state.begin_new_message(&mut out);
                        }
                        if new_id.is_some() {
                            state.current_message_id = new_id;
                        }
                        if let Some(model) = event
                            .get("message")
                            .and_then(|m| m.get("model"))
                            .and_then(Value::as_str)
                            .filter(|model| !model.is_empty())
                        {
                            state.model = Some(model.to_string());
                        }
                        // The message being generated states what went into its
                        // context (uncached input plus the cache it read and
                        // wrote) before its first delta.
                        if let Some(usage) = event.get("message").and_then(|m| m.get("usage"))
                            && let Some(context) = call_context_tokens(Some(usage))
                        {
                            state.last_call_context_tokens = Some(context);
                        }
                        return out;
                    }
                    Some("message_delta") => {
                        if let Some(stop_reason) = event
                            .get("delta")
                            .and_then(|d| d.get("stop_reason"))
                            .and_then(Value::as_str)
                            .filter(|reason| !reason.is_empty())
                        {
                            state.message_stop_reason = Some(stop_reason.to_string());
                        }
                        if let Some(usage) = event.get("usage").filter(|v| v.is_object()) {
                            let input = usage
                                .get("input_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let output = usage
                                .get("output_tokens")
                                .and_then(Value::as_i64)
                                .unwrap_or(0);
                            let cache_read =
                                usage.get("cache_read_input_tokens").and_then(Value::as_i64);
                            let cache_creation = usage
                                .get("cache_creation_input_tokens")
                                .and_then(Value::as_i64);
                            let context = call_context_tokens(Some(usage));
                            if context.is_some() {
                                state.last_call_context_tokens = context;
                            }
                            if input > 0 || output > 0 || cache_read.is_some() {
                                let record = UsageRecord {
                                    input_tokens: input,
                                    output_tokens: output,
                                    total_tokens: Some(input + output),
                                    thought_tokens: None,
                                    cache_read_tokens: cache_read,
                                    cache_creation_tokens: cache_creation,
                                    context_tokens: context.or(state.last_call_context_tokens),
                                    context_window: None,
                                    model: state.model.clone(),
                                    // A live reading of the message being
                                    // streamed, not a settled amount: the
                                    // turn's accounting row is the `result`'s
                                    // `turn` record (MF-05).
                                    basis: Some("live".to_string()),
                                    message_id: state.current_message_id.clone(),
                                    ..Default::default()
                                };
                                let mut ev = AdapterEvent::new(BerryEventPayload::UsageUpdated {
                                    usage: record,
                                })
                                .with_native_type("stream_event/message_delta");
                                if let Some(model) = &state.model {
                                    ev = ev.with_model(model.clone());
                                }
                                out.push(ev);
                            }
                        }
                        return out;
                    }
                    Some("message_stop") => {
                        state.settle_current_message(&mut out);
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
                            let mut ev = AdapterEvent::new(BerryEventPayload::MessageDelta {
                                stream: state.text_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            })
                            .with_native_type("stream_event/text_delta");
                            if let Some(model) = &state.model {
                                ev = ev.with_model(model.clone());
                            }
                            out.push(ev);
                        }
                    }
                    Some("thinking_delta") => {
                        let text = str_at(delta, "thinking").or_else(|| str_at(delta, "text"));
                        if let Some(text) = text.filter(|t| !t.is_empty()) {
                            let offset = state.thinking.chars().count() as u64;
                            state.thinking.push_str(text);
                            state.thinking_streamed = true;
                            let mut ev = AdapterEvent::new(BerryEventPayload::ThinkingDelta {
                                stream: state.thinking_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            })
                            .with_native_type("stream_event/thinking_delta");
                            if let Some(model) = &state.model {
                                ev = ev.with_model(model.clone());
                            }
                            out.push(ev);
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
            let message = value.get("message");
            let message_id = message
                .and_then(|m| m.get("id"))
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(String::from);
            let message_model = message.and_then(|m| m.get("model")).and_then(Value::as_str);
            // A provider API error arrives as a synthetic assistant message:
            // model `<synthetic>`, `is_api_error_message: true`, and the
            // provider's words in an ordinary text block. It is the provider
            // refusing, not the assistant speaking: no model is taken from it
            // and its text is never streamed as an answer (MF-08).
            let synthetic_error = message_model.is_some_and(|m| m == "<synthetic>")
                || value
                    .get("is_api_error_message")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            if sidechain.is_none() {
                if let Some(model) = message_model.filter(|m| !m.is_empty() && *m != "<synthetic>")
                {
                    state.model = Some(model.to_string());
                }
                // An aggregate assistant line with no preceding stream_event
                // still starts/ends a message of its own.
                if let (Some(current), Some(next)) = (&state.current_message_id, &message_id)
                    && current != next
                {
                    state.begin_new_message(&mut out);
                }
                if state.current_message_id.is_none() && message_id.is_some() {
                    state.current_message_id = message_id;
                }
                if synthetic_error || value.get("error").is_some_and(|v| !v.is_null()) {
                    let text = claude_synthetic_error_text(&value);
                    let api_type = str_at(&value, "api_error_type")
                        .or_else(|| str_at(&value, "apiErrorType"))
                        .map(String::from);
                    let api_status = value
                        .get("api_error_status")
                        .or_else(|| value.get("apiErrorStatus"))
                        .and_then(Value::as_i64);
                    let error_code = value
                        .get("error")
                        .filter(|v| v.is_string())
                        .and_then(Value::as_str)
                        .map(String::from)
                        .or_else(|| api_type.clone());
                    let kind = crate::diag::classify_error_kind(
                        &text,
                        api_type.as_deref().or(error_code.as_deref()),
                    );
                    let id = state
                        .last_error_id
                        .clone()
                        .unwrap_or_else(|| format!("claude-api-error-{}", state.turn_id));
                    state.last_error_id = Some(id.clone());
                    let error = ErrorRecord {
                        id,
                        kind: kind.to_string(),
                        message: text,
                        code: error_code,
                        retryable: Some(matches!(kind, "rate_limit" | "overloaded" | "timeout")),
                        source: Some("claude".to_string()),
                        http_status_code: api_status,
                        origin: api_type,
                        native_info: Some(json!({
                            "isApiErrorMessage": true,
                            "apiErrorStatus": api_status,
                            "apiErrorOrigin": value.get("api_error_origin").cloned().unwrap_or(Value::Null),
                            "apiErrorParams": value.get("api_error_params").cloned().unwrap_or(Value::Null),
                            "error": value.get("error").cloned().unwrap_or(Value::Null),
                            "model": message_model,
                        })),
                        ..Default::default()
                    };
                    out.extend(state.diag.claude_terminal_error(error));
                    return out;
                }
            }
            // The main conversation's calls alone say what its context is; a
            // subagent's line carries the subagent's smaller one.
            if sidechain.is_none()
                && let Some(message) = message
                && let Some(context) = call_context_tokens(message.get("usage"))
            {
                state.last_call_context_tokens = Some(context);
            }
            let content = match message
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
                            // accumulate text for this message.
                            if !state.text_streamed && state.text.is_empty() {
                                state.text.push_str(text);
                                state.text_streamed = true;
                                let mut ev = AdapterEvent::new(BerryEventPayload::MessageDelta {
                                    stream: state.text_stream(),
                                    offset: 0,
                                    delta: text.to_string(),
                                    revision: Some(1),
                                })
                                .with_native_type("assistant/text");
                                if let Some(model) = &state.model {
                                    ev = ev.with_model(model.clone());
                                }
                                out.push(ev);
                            }
                        }
                    }
                    Some("thinking") => {
                        if sidechain.is_some() {
                            continue;
                        }
                        if let Some(text) = str_at(block, "thinking").filter(|t| !t.is_empty())
                            && !state.thinking_streamed
                        {
                            let offset = state.thinking.chars().count() as u64;
                            state.thinking.push_str(text);
                            state.thinking_streamed = true;
                            let mut ev = AdapterEvent::new(BerryEventPayload::ThinkingDelta {
                                stream: state.thinking_stream(),
                                offset,
                                delta: text.to_string(),
                                revision: Some(1),
                            })
                            .with_native_type("assistant/thinking");
                            if let Some(model) = &state.model {
                                ev = ev.with_model(model.clone());
                            }
                            out.push(ev);
                        }
                    }
                    Some("tool_use") | Some("server_tool_use") => {
                        let id = str_at(block, "id")
                            .map(String::from)
                            .unwrap_or_else(|| format!("tool-{}", state.tools.len() + 1));
                        let name = str_at(block, "name").unwrap_or("").to_string();
                        let input = block.get("input").filter(|v| !v.is_null()).cloned();
                        let server_side = str_at(block, "type") == Some("server_tool_use");
                        let record = ToolCallRecord {
                            call_id: id.clone(),
                            native_call_id: Some(id.clone()),
                            name: Some(name.clone()),
                            native_name: Some(name.clone()),
                            title: None,
                            kind: if server_side {
                                ToolKind::Fetch
                            } else {
                                map_tool_name(&name)
                            },
                            status: ToolStatus::InProgress,
                            scope: server_side.then(|| "server".to_string()),
                            input: input.clone(),
                            parent_item_id: state.current_message_id.clone(),
                            agent_id: sidechain.clone(),
                            ..Default::default()
                        };
                        state.tools.insert(id.clone(), record.clone());
                        let mut event = AdapterEvent::new(BerryEventPayload::ToolStarted {
                            tool: record.clone(),
                        })
                        .with_item(id.clone())
                        .with_native_type("assistant/tool_use");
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
            if sidechain.is_none() {
                state.settle_current_message(&mut out);
            }
        }
        "user" => {
            let sidechain = sidechain_parent_id(&value);
            let tool_use_result = value.get("toolUseResult").filter(|v| !v.is_null()).cloned();
            let content = match value
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                Some(c) => c,
                None => return out,
            };
            if sidechain.is_none() {
                // A tool result closes the assistant message that asked for it.
                state.settle_current_message(&mut out);
            }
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
                if let Some(structured) = tool_use_result.clone() {
                    record.structured_output = Some(structured);
                }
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
                let mut event = AdapterEvent::new(payload)
                    .with_item(call_id.clone())
                    .with_native_type("user/tool_result");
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
        "tool_progress" => {
            let elapsed = value
                .get("elapsed_time_seconds")
                .or_else(|| value.get("elapsedTimeSeconds"))
                .and_then(Value::as_f64);
            let call_id = str_at(&value, "tool_use_id")
                .or_else(|| str_at(&value, "toolUseId"))
                .map(String::from);
            if let Some(call_id) = call_id
                && let Some(record) = state.tools.get_mut(&call_id)
            {
                let mut progress = record.progress.take().unwrap_or_else(|| json!({}));
                if let Some(elapsed) = elapsed
                    && let Some(obj) = progress.as_object_mut()
                {
                    obj.insert("elapsedSeconds".into(), json!(elapsed));
                }
                if let Some(task_id) =
                    str_at(&value, "task_id").or_else(|| str_at(&value, "taskId"))
                    && let Some(obj) = progress.as_object_mut()
                {
                    obj.insert("taskId".into(), json!(task_id));
                }
                record.progress = Some(progress);
                let updated = record.clone();
                out.push(
                    AdapterEvent::new(BerryEventPayload::ToolUpdated { tool: updated })
                        .with_item(call_id)
                        .with_native_type("tool_progress"),
                );
            }
        }
        "tool_use_summary" => {
            if let Some(summary) = str_at(&value, "summary").filter(|s| !s.trim().is_empty()) {
                let ids = value
                    .get("preceding_tool_use_ids")
                    .or_else(|| value.get("precedingToolUseIds"))
                    .cloned()
                    .unwrap_or(Value::Null);
                out.push(
                    AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("info".to_string()),
                        title: Some("Tools used".to_string()),
                        description: None,
                        message: Some(summary.to_string()),
                        code: Some("tool_summary".to_string()),
                        source: Some("claude".to_string()),
                        data: Some(json!({ "precedingToolUseIds": ids })),
                        in_transcript: None,
                    })
                    .with_native_type("tool_use_summary"),
                );
            }
        }
        "result" => {
            state.settle_current_message(&mut out);
            if let Some(session_id) = str_at(&value, "session_id")
                .map(str::trim)
                .filter(|id| !id.is_empty())
            {
                state.native_session_id = Some(session_id.to_string());
                state.session_id = Some(session_id.to_string());
            }
            let subtype = str_at(&value, "subtype");
            let is_error = value
                .get("is_error")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
                || subtype.map(|s| s.starts_with("error")).unwrap_or(false)
                || value.get("error").is_some_and(|v| v != &Value::Null);
            // A resumed CLI answers a queued background notice with an empty
            // result (`num_turns: 0`) before taking the runner's prompt. That
            // is not the turn's outcome; the real turn follows.
            let preliminary = result_is_preliminary(&value);
            let model = str_at(&value, "model").or(state.model.as_deref());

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
                let thought_tokens = usage
                    .get("output_tokens_details")
                    .and_then(|d| d.get("thinking_tokens"))
                    .and_then(|v| v.as_i64());
                // The CLI's result carries cumulative totals for the native
                // session (`total_cost_usd`, `duration_api_ms`, `modelUsage`)
                // and a per-result model breakdown
                // (`model_usage_since_last_result`): report the difference
                // from the baseline, never the whole session's running sum
                // (MF-04, 2026-12-29).
                let cumulative_models = parse_claude_model_usage(value.get("modelUsage"));
                let mut model_usage =
                    parse_claude_model_usage(value.get("model_usage_since_last_result"));
                if model_usage.is_empty() {
                    model_usage =
                        diff_model_usage(&cumulative_models, &state.usage_baseline.models);
                }
                if model_usage.is_empty() {
                    model_usage = cumulative_models.clone();
                }
                let context_window = model_usage
                    .iter()
                    .find(|entry| Some(entry.model.as_str()) == model)
                    .or_else(|| model_usage.first())
                    .or_else(|| {
                        cumulative_models
                            .iter()
                            .find(|entry| Some(entry.model.as_str()) == model)
                    })
                    .or_else(|| cumulative_models.first())
                    .and_then(|entry| entry.context_window)
                    .filter(|window| *window > 0);
                let raw_cost_micros = micros(value.get("total_cost_usd").and_then(Value::as_f64));
                let raw_duration_api_ms = value.get("duration_api_ms").and_then(Value::as_i64);
                let cost_usd = raw_cost_micros.map(|raw| {
                    raw.saturating_sub(state.usage_baseline.cost_micros).max(0) as f64 / 1_000_000.0
                });
                let duration_api_ms = raw_duration_api_ms.map(|raw| {
                    raw.saturating_sub(state.usage_baseline.duration_api_ms)
                        .max(0)
                });
                if raw_cost_micros.is_some()
                    || raw_duration_api_ms.is_some()
                    || !cumulative_models.is_empty()
                {
                    let mut baseline = state.usage_baseline.clone();
                    if let Some(native) = state.native_session_id.clone() {
                        baseline.native_session_id = Some(native);
                    }
                    if let Some(raw) = raw_cost_micros {
                        baseline.cost_micros = raw;
                    }
                    if let Some(raw) = raw_duration_api_ms {
                        baseline.duration_api_ms = raw;
                    }
                    if !cumulative_models.is_empty() {
                        baseline.models = model_baselines(&cumulative_models);
                    }
                    state.usage_baseline = baseline;
                    state.usage_baseline_dirty = true;
                }
                let record = UsageRecord {
                    input_tokens,
                    output_tokens,
                    total_tokens: Some(input_tokens + output_tokens),
                    thought_tokens,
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
                    cost_usd,
                    duration_api_ms,
                    basis: Some("turn".to_string()),
                    model_usage: (!model_usage.is_empty()).then(|| model_usage.clone()),
                    ..Default::default()
                };
                state.usage = Some(record.clone());
                out.push(
                    AdapterEvent::new(BerryEventPayload::UsageUpdated { usage: record })
                        .with_native_type("result/usage"),
                );

                // The old Web's turn-summary parser reads snake_case keys and
                // an object-shaped modelUsage map; keep that shape and add the
                // structured extras alongside it.
                let mut model_usage_map = serde_json::Map::new();
                for entry in &model_usage {
                    model_usage_map.insert(
                        entry.model.clone(),
                        json!({
                            "inputTokens": entry.input_tokens,
                            "outputTokens": entry.output_tokens,
                            "cacheReadInputTokens": entry.cache_read_tokens,
                            "cacheCreationInputTokens": entry.cache_creation_tokens,
                            "thinkingTokens": entry.thought_tokens,
                            "costUSD": entry.cost_usd,
                            "contextWindow": entry.context_window,
                            "maxOutputTokens": entry.max_output_tokens,
                            "webSearchRequests": entry.web_search_requests,
                            "provider": entry.provider,
                        }),
                    );
                }
                let summary = json!({
                    "provider": "claude",
                    "model": model,
                    "usage": usage,
                    "modelUsage": Value::Object(model_usage_map),
                    // Per-result differences, not the native session's sums.
                    "total_cost_usd": cost_usd,
                    "num_turns": value.get("num_turns").cloned().unwrap_or(Value::Null),
                    "duration_ms": value.get("duration_ms").cloned().unwrap_or(Value::Null),
                    "api_duration_ms": duration_api_ms,
                    "generation_ms": value.get("generation_ms").cloned().unwrap_or(Value::Null),
                    "generation_output_tokens": value
                        .get("generation_output_tokens")
                        .cloned()
                        .unwrap_or(Value::Null),
                    "result_index": value.get("result_index").cloned().unwrap_or(Value::Null),
                    "terminal_reason": value.get("terminal_reason").cloned().unwrap_or(Value::Null),
                    "stop_reason": state.message_stop_reason.clone().or_else(|| state.stop_reason.clone()),
                    "is_error": is_error,
                    "turn_id": state.turn_id,
                    "permission_denials": value.get("permission_denials").cloned().unwrap_or(Value::Null),
                    "subagent_stats": value.get("subagent_stats").cloned().unwrap_or(Value::Null),
                    "safety_stops": value.get("safety_stops").cloned().unwrap_or(Value::Null),
                });
                out.push(
                    AdapterEvent::new(BerryEventPayload::UsageRoundSummary { summary })
                        .with_native_type("result/summary"),
                );
            }

            state.stop_reason = match str_at(&value, "stop_reason") {
                Some(s) => Some(s.to_string()),
                None => match subtype {
                    Some("success") => Some(
                        state
                            .message_stop_reason
                            .clone()
                            .unwrap_or_else(|| "end_turn".to_string()),
                    ),
                    Some(other) => Some(other.to_string()),
                    None => state.message_stop_reason.clone(),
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
                let api_type = str_at(&value, "api_error_type")
                    .or_else(|| str_at(&value, "apiErrorType"))
                    .map(String::from);
                let api_status = value
                    .get("api_error_status")
                    .or_else(|| value.get("apiErrorStatus"))
                    .and_then(Value::as_i64);
                let terminal_reason = str_at(&value, "terminal_reason").map(String::from);
                let code = api_type
                    .clone()
                    .or_else(|| terminal_reason.clone())
                    .or_else(|| subtype.filter(|s| *s != "success").map(String::from));
                let kind = classify_claude_result_error(&message, code.as_deref());
                let id = state
                    .last_error_id
                    .clone()
                    .unwrap_or_else(|| format!("claude-result-error-{}", state.turn_id));
                state.last_error_id = Some(id.clone());
                let error = ErrorRecord {
                    id,
                    kind: kind.to_string(),
                    message,
                    code,
                    retryable: Some(matches!(kind, "rate_limit" | "overloaded" | "timeout")),
                    source: Some("claude".to_string()),
                    http_status_code: api_status,
                    origin: api_type,
                    native_info: Some(json!({
                        "terminalReason": terminal_reason,
                        "subtype": subtype,
                    })),
                    ..Default::default()
                };
                out.extend(state.diag.claude_terminal_error(error));
            } else if preliminary {
                // The empty result of an answered background notice: leave
                // the outcome unset for the real turn's result to decide.
                state.outcome = None;
            } else {
                state.outcome = Some("completed".into());
                // A successful result closes the dedupe chain: a later error
                // in the same turn gets its own id instead of overwriting it.
                state.last_error_id = None;
                out.extend(state.diag.resolve());
            }
            if let Some(denials) = value
                .get("permission_denials")
                .and_then(Value::as_array)
                .filter(|denials| !denials.is_empty())
            {
                out.push(
                    AdapterEvent::new(BerryEventPayload::Notice {
                        severity: Some("warning".to_string()),
                        title: Some("Permission denied".to_string()),
                        description: None,
                        message: Some(format!("{} permission request(s) denied", denials.len())),
                        code: Some("permission_denied".to_string()),
                        source: Some("claude".to_string()),
                        data: Some(Value::Array(denials.clone())),
                        in_transcript: None,
                    })
                    .with_native_type("result/permission_denials"),
                );
            }
            if let Some(command) = str_at(&value, "local_command").filter(|c| !c.trim().is_empty())
            {
                let command_id = format!("claude-result-cmd-{}", state.turn_id);
                out.push(
                    AdapterEvent::new(BerryEventPayload::CommandCompleted {
                        command_id,
                        name: Some(command.trim_start_matches('/').to_string()),
                        outcome: if is_error { "error" } else { "success" }.to_string(),
                        output: str_at(&value, "result").map(String::from),
                        source_event_seq: None,
                    })
                    .with_native_type("result/local_command"),
                );
            }
        }
        _ => {}
    }
    out
}

/// A Claude `task_notification` that ends a background workflow's task tells
/// the workflow axis too: the workflow record moves to completed/failed/
/// cancelled with the task (job_id is the task id).
pub(crate) fn claude_workflow_task_finished(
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

pub(crate) fn claude_special_tool_start(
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

pub(crate) fn claude_special_tool_result(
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
    out
}
