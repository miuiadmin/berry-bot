//! Pure stream-json parsing for the Claude Code adapter (A-16 module split).
//!
//! Extracted from `adapters/claude/mod.rs`: the per-turn parse state
//! (`ClaudeTurnState`), line parser (`parse_claude_line` /
//! `parse_claude_line_at`), turn flush, usage-baseline math, and the
//! subagent/init/task helpers. `mod.rs` re-exports the public surface.

#![allow(unused_imports)]

mod summary;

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

pub(crate) fn classify_claude_result_error(
    message: &str,
    code: Option<&str>,
    http_status: Option<i64>,
) -> &'static str {
    match code {
        Some("error_max_turns") | Some("max_turns") => "max_turns",
        Some("error_max_budget_usd") | Some("max_budget") => "max_budget",
        Some("error_max_structured_output_retries") => "structured_output",
        Some("error_during_execution") => {
            let classified = crate::diag::classify_error_kind_v2(
                message,
                None,
                http_status,
                None,
                Some("provider"),
            );
            if classified == "provider_error" {
                "execution_error"
            } else {
                classified
            }
        }
        Some("prompt_too_long") => "context_length",
        other => crate::diag::classify_error_kind_v2(
            message,
            other,
            http_status,
            other,
            Some("provider"),
        ),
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

mod dispatch;
pub use dispatch::{flush_claude_turn, parse_claude_line, parse_claude_line_at};
