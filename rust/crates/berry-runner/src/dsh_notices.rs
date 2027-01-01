//! DSH stream notice parsing, pacing, and human-readable formatting
//! extracted from `dsh_bridges.rs` (graduating `dsh_bridges.rs` < 1,500 lines).

use std::time::Duration;

use serde_json::Value;

use crate::dsh_bridges::{
    Notice, TodoListItem, bounded, finite_in_range, optional_bounded, optional_short, utf16_len,
};

pub(crate) fn parse_notice(raw: &Value) -> Option<Notice> {
    Some(match raw.get("kind")?.as_str()? {
        "compaction-start" => Notice::CompactionStart {
            compaction_id: optional_short(raw.get("compactionId"), 128)?,
            manual: raw.get("turn").is_some_and(Value::is_null)
                || raw.get("manual").and_then(Value::as_bool).unwrap_or(false),
            trigger: optional_short(raw.get("trigger"), 64)?,
            source_command_id: optional_short(raw.get("sourceCommandId"), 128)?,
        },
        "compaction-end" => Notice::CompactionEnd {
            error: optional_bounded(Some(raw.get("error")?), 400)?.unwrap_or_default(),
            compaction_id: optional_short(raw.get("compactionId"), 128)?,
            source_command_id: optional_short(raw.get("sourceCommandId"), 128)?,
        },
        "compaction-summary" => Notice::CompactionSummary {
            compaction_id: optional_short(raw.get("compactionId"), 128)?,
            summary: optional_bounded(raw.get("summary"), 8000)?.unwrap_or_default(),
            tokens_before: finite_in_range(raw.get("tokensBefore"), 1e15).map(|v| v as i64),
            model: optional_short(raw.get("model"), 200)?,
            provider: optional_short(raw.get("provider"), 200)?,
            usage: raw.get("usage").filter(|v| !v.is_null()).cloned(),
            max_tokens: finite_in_range(raw.get("maxTokens"), 1e15).map(|v| v as i64),
            shadowed_range: raw.get("shadowedRange").filter(|v| !v.is_null()).cloned(),
            shadowed_seqs: raw
                .get("shadowedSeqs")
                .and_then(Value::as_array)
                .map(|items| items.iter().filter_map(Value::as_i64).collect()),
            source_command_id: optional_short(raw.get("sourceCommandId"), 128)?,
        },
        "usage" => Notice::Usage {
            input_tokens: finite_in_range(raw.get("inputTokens"), 1e15).map(|v| v as i64),
            output_tokens: finite_in_range(raw.get("outputTokens"), 1e15).map(|v| v as i64),
            total_tokens: finite_in_range(raw.get("totalTokens"), 1e15).map(|v| v as i64),
            cache_read_tokens: finite_in_range(raw.get("cacheReadTokens"), 1e15).map(|v| v as i64),
            cache_write_tokens: finite_in_range(raw.get("cacheWriteTokens"), 1e15)
                .map(|v| v as i64),
            reasoning_tokens: finite_in_range(raw.get("reasoningTokens"), 1e15).map(|v| v as i64),
            turn: finite_in_range(raw.get("turn"), 1e9).map(|v| v as i64),
            step: finite_in_range(raw.get("step"), 1e9).map(|v| v as i64),
            model: optional_short(raw.get("model"), 200)?,
        },
        "retry-started" => Notice::RetryStarted {
            retry_id: bounded(raw.get("retryId")?, 128)?,
            retry: finite_in_range(raw.get("retry"), 1e6).map(|v| v as i64),
        },
        "subagent-start" => Notice::SubagentStart {
            child_id: bounded(raw.get("childId")?, 128)?,
            label: optional_short(raw.get("label"), 200)?,
            mode: optional_short(raw.get("mode"), 64)?,
            name: optional_short(raw.get("name"), 200)?,
        },
        "subagent-end" => Notice::SubagentEnd {
            child_id: bounded(raw.get("childId")?, 128)?,
            label: optional_short(raw.get("label"), 200)?,
            text: optional_short(raw.get("text"), 2000)?,
            outcome: optional_short(raw.get("outcome"), 64)?,
        },
        "injected-message" => Notice::InjectedMessage {
            source_kind: bounded(raw.get("sourceKind")?, 64)?,
            text: bounded(raw.get("text")?, 2000)?,
            turn: finite_in_range(raw.get("turn"), 1e9).map(|v| v as i64),
        },
        "tool-result-meta" => Notice::ToolResultMeta {
            call_id: bounded(raw.get("callId")?, 128)?,
            meta: raw.get("meta").cloned(),
            error_name: optional_short(raw.get("errorName"), 120)?,
            error_code: optional_short(raw.get("errorCode"), 120)?,
            error_reason: optional_short(raw.get("errorReason"), 400)?,
        },
        "turn-end" => Notice::TurnEnd {
            reason_kind: bounded(raw.get("reasonKind")?, 32)?,
            reason_code: optional_short(raw.get("reasonCode"), 120)?,
            reason_message: optional_short(raw.get("reasonMessage"), 400)?,
            abort_reason: optional_short(raw.get("abortReason"), 64)?,
            failure_status: finite_in_range(raw.get("failureStatus"), 1e6).map(|v| v as i64),
            failure_retry_after_ms: finite_in_range(raw.get("failureRetryAfterMs"), 3_600_000.0)
                .map(|v| v as i64),
            failure_request_id: optional_short(raw.get("failureRequestId"), 128)?,
            turn: finite_in_range(raw.get("turn"), 1e9).map(|v| v as i64),
        },
        "command-start" => Notice::CommandStart {
            command_id: bounded(raw.get("commandId")?, 128)?,
            name: bounded(raw.get("name")?, 80)?,
            args: optional_short(raw.get("args"), 1000)?,
            source: optional_short(raw.get("source"), 64)?,
        },
        "tool-call-preparing" => Notice::ToolCallPreparing {
            chars: finite_in_range(raw.get("chars"), 100_000_000.0)?,
            elapsed_ms: finite_in_range(raw.get("elapsedMs"), 86_400_000.0)?,
            name: optional_short(raw.get("name"), 120)?,
        },
        "tool-running" => Notice::ToolRunning {
            elapsed_ms: finite_in_range(raw.get("elapsedMs"), 86_400_000.0)?,
            name: optional_short(raw.get("name"), 120)?,
        },
        "session-title" => Notice::SessionTitle {
            title: bounded(raw.get("title")?, 200)?,
        },
        "subagent-progress" => Notice::SubagentProgress {
            child_id: optional_short(raw.get("childId"), 128)?.unwrap_or_default(),
            label: optional_short(raw.get("label"), 200)?,
            text: optional_bounded(raw.get("text"), 2000)?.unwrap_or_default(),
            final_msg: raw.get("final").and_then(Value::as_bool).unwrap_or(false),
            elapsed_ms: finite_in_range(raw.get("elapsedMs"), 86_400_000.0),
        },
        "model-retry" => Notice::ModelRetry {
            retry: finite_in_range(raw.get("retry"), 1_000_000.0)?,
            max_retries: finite_in_range(raw.get("maxRetries"), 1_000_000.0)?,
            delay_ms: finite_in_range(raw.get("delayMs"), 1_600_000.0)?,
            code: optional_short(raw.get("code"), 120)?,
            message: optional_short(raw.get("message"), 400)?,
            retry_id: optional_short(raw.get("retryId"), 128)?,
            provider: optional_short(raw.get("provider"), 128)?,
            retryable: raw.get("retryable").and_then(Value::as_bool),
            status_code: finite_in_range(raw.get("statusCode"), 1e6).map(|v| v as i64),
            provider_retry_after_ms: finite_in_range(raw.get("retryAfterMs"), 3_600_000.0)
                .map(|v| v as i64),
            request_id: optional_short(raw.get("requestId"), 128)?,
        },
        "todo-list" => {
            let todos = raw
                .get("todos")?
                .as_array()?
                .iter()
                .take(200)
                .filter_map(|entry| {
                    let content = entry.get("content").and_then(Value::as_str)?.trim();
                    if content.is_empty() || utf16_len(content) > 500 {
                        return None;
                    }
                    let status = entry
                        .get("status")
                        .and_then(Value::as_str)
                        .filter(|status| utf16_len(status) <= 32)
                        .map(String::from);
                    Some(TodoListItem {
                        content: content.to_string(),
                        status,
                    })
                })
                .collect();
            Notice::TodoList { todos }
        }
        "plan-mode" => Notice::PlanMode {
            active: raw.get("active")?.as_bool()?,
        },
        "job-started" => Notice::JobStarted {
            job_id: bounded(raw.get("jobId")?, 128)?,
            kind: optional_short(raw.get("jobKind"), 64)?,
            label: optional_short(raw.get("label"), 200)?,
            started_at_ms: finite_in_range(raw.get("startedAtMs"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            tool_call_id: optional_short(raw.get("toolCallId"), 128)?,
            root_call_id: optional_short(raw.get("rootCallId"), 128)?,
            owner: optional_short(raw.get("owner"), 128)?,
        },
        "job-output" => Notice::JobOutput {
            job_id: bounded(raw.get("jobId")?, 128)?,
            call_id: optional_short(raw.get("callId"), 128)?,
            text: optional_bounded(raw.get("text"), 4000)?.unwrap_or_default(),
        },
        "job-settled" => Notice::JobSettled {
            job_id: bounded(raw.get("jobId")?, 128)?,
            status: bounded(raw.get("status")?, 32)?,
            detail: optional_short(raw.get("detail"), 400)?,
            exit_code: finite_in_range(raw.get("exitCode"), 1_000_000.0).map(|value| value as i64),
            finished_at_ms: finite_in_range(raw.get("finishedAtMs"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            cause: optional_short(raw.get("cause"), 64)?,
            producer_reported: raw.get("producerReported").and_then(Value::as_bool),
            result: optional_short(raw.get("result"), 400)?,
        },
        "command-done" => Notice::CommandDone {
            command_id: optional_short(raw.get("commandId"), 128)?,
            name: bounded(raw.get("name")?, 80)?,
            outcome: bounded(raw.get("outcome")?, 32)?,
            text: optional_short(raw.get("text"), 400)?,
            source_event_seq: finite_in_range(raw.get("sourceEventSeq"), 1e15).map(|v| v as i64),
        },
        "goal-change" => Notice::GoalChange {
            operation: bounded(raw.get("operation")?, 32)?,
            goal_id: optional_short(raw.get("goalId"), 128)?.unwrap_or_default(),
            objective: optional_bounded(raw.get("objective"), 2000)?,
            phase: optional_short(raw.get("phase"), 32)?,
            revision: finite_in_range(raw.get("revision"), 1_000_000_000.0)
                .map(|value| value as i64),
            blocked_message: optional_short(raw.get("blockedMessage"), 400)?,
            max_goal_rounds: finite_in_range(raw.get("maxGoalRounds"), 1_000_000.0)
                .map(|value| value as i64),
            rounds_started: finite_in_range(raw.get("roundsStarted"), 1_000_000.0)
                .map(|value| value as i64),
            created_at: finite_in_range(raw.get("goalCreatedAt"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            updated_at: finite_in_range(raw.get("goalUpdatedAt"), 4_102_444_800_000.0)
                .map(|value| value as i64),
            blocked_code: optional_short(raw.get("blockedCode"), 64)?,
        },
        _ => return None,
    })
}

/// How long a tool has to run (or a tool call's arguments to stream) before
/// "still at it" is worth saying, and how often it is said then.
pub const LONG_TOOL_NOTICE_AFTER_MS: i64 = 30_000;
pub const LONG_TOOL_NOTICE_EVERY: Duration = Duration::from_secs(30);

/// Whether a "still running / still composing" notice has run long enough to
/// be news; everything else is, at its own pace.
pub fn notice_worth_saying_yet(notice: &Notice) -> bool {
    match notice {
        Notice::ToolCallPreparing { elapsed_ms, .. } | Notice::ToolRunning { elapsed_ms, .. } => {
            *elapsed_ms >= LONG_TOOL_NOTICE_AFTER_MS as f64
        }
        _ => true,
    }
}

/// Which notices are said how often at most: the same thing happening again
/// is not news for a while.
fn pacing(notice: &Notice) -> (&'static str, Duration) {
    match notice {
        // Each retry attempt and each compaction start/end is a state change,
        // not repeated chatter: pacing them swallowed the second retry or a
        // quick follow-up compaction entirely.
        Notice::ModelRetry { .. } => ("model-retry", Duration::ZERO),
        Notice::RetryStarted { .. } => ("retry-started", Duration::ZERO),
        Notice::CompactionStart { .. } => ("compaction", Duration::ZERO),
        Notice::CompactionEnd { .. } => ("compaction-error", Duration::ZERO),
        Notice::CompactionSummary { .. } => ("compaction-summary", Duration::ZERO),
        Notice::Usage { .. } => ("usage", Duration::ZERO),
        Notice::SubagentStart { .. } => ("subagent-start", Duration::ZERO),
        Notice::SubagentEnd { .. } => ("subagent-end", Duration::ZERO),
        Notice::InjectedMessage { .. } => ("injected-message", Duration::ZERO),
        Notice::ToolResultMeta { .. } => ("tool-result-meta", Duration::ZERO),
        Notice::TurnEnd { .. } => ("turn-end", Duration::ZERO),
        Notice::CommandStart { .. } => ("command-start", Duration::ZERO),
        // A tool that takes a while is worth a word once it has, and then
        // every half minute at most — not from its fifth second, which is
        // how long an ordinary command takes (`notice_worth_saying_yet`).
        Notice::ToolCallPreparing { .. } => ("tool-preparing", LONG_TOOL_NOTICE_EVERY),
        Notice::ToolRunning { .. } => ("tool-running", LONG_TOOL_NOTICE_EVERY),
        // State snapshots, not repeated chatter: each write is the new state.
        Notice::TodoList { .. } => ("todo-list", Duration::ZERO),
        Notice::PlanMode { .. } => ("plan-mode", Duration::ZERO),
        Notice::JobStarted { .. } => ("job-started", Duration::ZERO),
        Notice::JobOutput { .. } => ("job-output", Duration::ZERO),
        Notice::JobSettled { .. } => ("job-settled", Duration::ZERO),
        Notice::CommandDone { .. } => ("command-done", Duration::ZERO),
        Notice::GoalChange { .. } => ("goal-change", Duration::ZERO),
        Notice::SubagentProgress { .. } => ("subagent-progress", Duration::ZERO),
        Notice::SessionTitle { .. } => ("session-title", Duration::ZERO),
    }
}

/// The pacing key of a notice and the least time between two of its kind.
pub fn notice_pacing(notice: &Notice) -> (&'static str, Duration) {
    pacing(notice)
}

/// A gateway or transport error as a person can read it: markup (a 502 HTML
/// page, for example) is dropped, whitespace is collapsed and the result is
/// bounded. The raw body stays on the wire for transport diagnostics; it is
/// not useful — and is ugly — in a retry notice.
/// A gateway or provider often wraps its human-readable line in JSON
/// (`{"error":{"message":"..."}}` or `{"message":"..."}`) or sends a whole
/// HTML error page. Say the readable line in the notice; raw gateway ids and
/// markup stay out of the user's chat. Anything else is cleaned as before.
fn readable_error_detail(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if !(trimmed.starts_with('{') || trimmed.starts_with('[')) {
        return None;
    }
    let value: Value = serde_json::from_str(trimmed).ok()?;
    if let Value::String(s) = &value
        && !s.trim().is_empty()
    {
        return Some(s.trim().to_string());
    }
    for pointer in [
        "/error/message",
        "/message",
        "/detail",
        "/reason",
        "/error",
        "/error/detail",
    ] {
        if let Some(found) = value.pointer(pointer).and_then(Value::as_str)
            && !found.trim().is_empty()
        {
            return Some(found.trim().to_string());
        }
    }
    None
}

fn clean_error_detail(text: &str) -> String {
    if let Some(readable) = readable_error_detail(text) {
        return clean_detail_limit(&readable, 160);
    }
    clean_detail_limit(text, 160)
}

fn clean_detail_limit(text: &str, max: usize) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if !in_tag
            && c == '<'
            && chars
                .peek()
                .is_some_and(|next| next.is_ascii_alphabetic() || matches!(next, '/' | '!' | '?'))
        {
            in_tag = true;
            if !out.is_empty() && !out.chars().last().is_some_and(char::is_whitespace) {
                out.push(' ');
            }
            continue;
        }
        if in_tag {
            if c == '>' {
                in_tag = false;
            }
            continue;
        }
        out.push(c);
    }
    let joined = out.split_whitespace().collect::<Vec<_>>().join(" ");
    joined.chars().take(max).collect()
}

/// A notice as the session is told of it.
pub fn notice_message(notice: &Notice) -> String {
    match notice {
        Notice::ModelRetry {
            retry,
            max_retries,
            delay_ms,
            code,
            message,
            ..
        } => {
            let attempt = if *max_retries > 0.0 {
                format!("{retry}/{max_retries}")
            } else {
                format!("{retry}")
            };
            let code = code.as_deref().map(clean_error_detail);
            let message = message.as_deref().map(clean_error_detail);
            let details: Vec<String> = [code.as_deref(), message.as_deref()]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .map(str::to_string)
                .collect();
            let detail = if details.is_empty() {
                String::new()
            } else {
                format!(" ({})", details.join(": "))
            };
            let wait = if *delay_ms > 0.0 {
                format!(" in {}s", (*delay_ms / 1000.0).round().max(1.0))
            } else {
                String::new()
            };
            format!("DSH model request failed{detail}; retrying {attempt}{wait}.")
        }
        Notice::RetryStarted { .. } => "DSH retrying the model request.".to_string(),
        Notice::CompactionStart { .. } => {
            "DSH is compacting the conversation context; replies will resume after it finishes."
                .to_string()
        }
        Notice::CompactionEnd { error, .. } => {
            format!(
                "DSH context compaction failed: {}",
                clean_error_detail(error)
            )
        }
        Notice::CompactionSummary { summary, .. } => {
            format!(
                "DSH compaction summary: {}",
                clean_detail_limit(summary, 400)
            )
        }
        Notice::Usage { .. } => "DSH usage update.".to_string(),
        Notice::SubagentStart { label, .. } => format!(
            "DSH subagent ({}) started.",
            label.as_deref().unwrap_or("subagent")
        ),
        Notice::SubagentEnd { label, text, .. } => format!(
            "DSH subagent ({}) finished: {}",
            label.as_deref().unwrap_or("subagent"),
            clean_detail_limit(text.as_deref().unwrap_or(""), 400)
        ),
        Notice::InjectedMessage {
            source_kind, text, ..
        } => {
            format!(
                "DSH injected ({source_kind}): {}",
                clean_detail_limit(text, 400)
            )
        }
        Notice::ToolResultMeta { .. } => "DSH tool result metadata.".to_string(),
        Notice::TurnEnd { reason_kind, .. } => format!("DSH turn ended: {reason_kind}"),
        Notice::CommandStart { name, .. } => format!("DSH running command {name}."),
        Notice::ToolRunning { name, elapsed_ms } => format!(
            "DSH is still running a tool{}: {}s so far without returning.",
            name.as_deref()
                .filter(|name| !name.trim().is_empty())
                .map(|name| format!(" ({name})"))
                .unwrap_or_default(),
            (elapsed_ms / 1000.0).round().max(1.0) as i64
        ),
        Notice::SessionTitle { title } => format!("DSH session title: {title}"),
        Notice::SubagentProgress {
            label,
            text,
            final_msg,
            elapsed_ms,
            ..
        } => format!(
            "DSH subagent ({}){}: {}",
            label
                .as_deref()
                .filter(|label| !label.trim().is_empty())
                .unwrap_or("subagent"),
            if *final_msg {
                match elapsed_ms {
                    Some(ms) => format!(" finished after {}s", (ms / 1000.0).round() as i64),
                    None => " finished".to_string(),
                }
            } else {
                String::new()
            },
            clean_detail_limit(text, 500)
        ),
        Notice::TodoList { todos } => {
            format!("DSH updated its todo list ({} items).", todos.len())
        }
        Notice::PlanMode { active } => format!(
            "DSH plan mode is now {}.",
            if *active { "on" } else { "off" }
        ),
        Notice::JobStarted {
            job_id,
            label,
            kind,
            ..
        } => format!(
            "DSH started a background job {}{}{}.",
            job_id,
            label
                .as_deref()
                .filter(|label| !label.trim().is_empty())
                .map(|label| format!(" ({label})"))
                .unwrap_or_default(),
            kind.as_deref()
                .filter(|kind| !kind.trim().is_empty())
                .map(|kind| format!(" [{kind}]"))
                .unwrap_or_default()
        ),
        Notice::JobOutput { job_id, text, .. } => {
            format!("DSH job {job_id} output: {}", clean_detail_limit(text, 400))
        }
        Notice::JobSettled {
            job_id,
            status,
            detail,
            exit_code,
            ..
        } => format!(
            "DSH background job {job_id} settled: {status}{}{}.",
            exit_code
                .map(|code| format!(" (exit code {code})"))
                .unwrap_or_default(),
            detail
                .as_deref()
                .map(clean_error_detail)
                .filter(|detail| !detail.is_empty())
                .map(|detail| format!(" — {detail}"))
                .unwrap_or_default()
        ),
        Notice::CommandDone {
            name,
            outcome,
            text,
            ..
        } => {
            if outcome == "success" {
                format!("DSH ran command {name}.")
            } else {
                format!(
                    "DSH command {name} failed{}.",
                    text.as_deref()
                        .map(clean_error_detail)
                        .filter(|detail| !detail.is_empty())
                        .map(|detail| format!(": {detail}"))
                        .unwrap_or_default()
                )
            }
        }
        Notice::GoalChange {
            operation,
            objective,
            phase,
            ..
        } => match operation.as_str() {
            "clear" => "DSH cleared its goal.".to_string(),
            _ => format!(
                "DSH goal {}: {}",
                match phase.as_deref() {
                    Some("complete") => "complete",
                    Some("paused") => "paused",
                    Some("blocked") => "blocked",
                    _ => "updated",
                },
                objective.clone().unwrap_or_default()
            ),
        },
        Notice::ToolCallPreparing {
            name,
            chars,
            elapsed_ms,
        } => format!(
            "DSH is still composing a tool call{}: {} characters of arguments streamed over {}s without committing yet.",
            name.as_deref()
                .map(|name| format!(" ({name})"))
                .unwrap_or_default(),
            thousands(*chars as u64),
            (elapsed_ms / 1000.0).round().max(1.0)
        ),
    }
}

/// A number as it is written with thousands separated.
fn thousands(mut value: u64) -> String {
    let mut groups = Vec::new();
    loop {
        groups.push((value % 1000).to_string());
        value /= 1000;
        if value == 0 {
            break;
        }
    }
    groups.reverse();
    groups.join(",")
}
