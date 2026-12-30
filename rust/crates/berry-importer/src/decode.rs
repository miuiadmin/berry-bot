//! Decode the three legacy message content families into displayable content
//! plus replay `BerryEvent`s.
//!
//! Legacy families (from the frozen TS hub `shared/src/messages.ts`, ADR 0001
//! permits decoding them only in the importer / fixtures):
//!
//! * `output` — `{role, content: {type: "output", data: <Claude/agy stream-json line>}}`
//!   where `data.type` is `user` | `assistant` | `system` | `result` |
//!   `agy_message` | `agy_tool_action`.
//! * `codex`  — `{role, content: {type: "codex", data: <agent payload>}}` where
//!   `data.type` is `message` | `reasoning` | `tool-call` | `tool-call-result` |
//!   `plan` / `plan_update` | `compact-summary` | `error` | `agent-run-*` |
//!   `thread-goal-updated` | `token_count` | `round-summary` | ...
//! * `event`  — `{role, content: {type: "event", data|event: <AgentEvent>}}`
//!   where the event type is `message` | `error` | `compact-summary` | ...
//!
//! Anything unrecognised falls back to `{"type":"legacy","raw": <original>}`
//! so no legacy row is silently lost.
//!
//! Events produced here are history (`origin: replay`), carry
//! `source.kind = agent`, `source.agent = "legacy"`,
//! `source.backend = "legacy-sqlite"` and deterministic `eventId`s derived via
//! `berry_protocol::derive_event_id` so re-running the importer deduplicates.

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel, ErrorRecord, EventIdInput,
    EventSource, GoalRecord, GoalStatus, Origin, PlanEntry, PlanRecord, SourceKind, StreamRef,
    ToolCallRecord, ToolKind, ToolStatus, derive_event_id,
};
use serde_json::{Value, json};

/// `source.agent` stamped on every imported event.
pub const LEGACY_AGENT: &str = "legacy";
/// `source.backend` stamped on every imported event.
pub const LEGACY_BACKEND: &str = "legacy-sqlite";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoleHint {
    User,
    Assistant,
    System,
}

impl RoleHint {
    pub fn as_str(&self) -> &'static str {
        match self {
            RoleHint::User => "user",
            RoleHint::Assistant => "assistant",
            RoleHint::System => "system",
        }
    }
}

/// Which legacy family a message was decoded from (for aggregated warnings).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LegacyKind {
    Output,
    Codex,
    Event,
    RoleText,
    #[default]
    Unknown,
}

impl LegacyKind {
    pub fn label(&self) -> &'static str {
        match self {
            LegacyKind::Output => "output",
            LegacyKind::Codex => "codex",
            LegacyKind::Event => "event",
            LegacyKind::RoleText => "role_text",
            LegacyKind::Unknown => "unknown",
        }
    }
}

/// Result of decoding one legacy message.
#[derive(Debug, Clone)]
pub struct DecodedMessage {
    /// Role for the `messages` projection row: `user` | `assistant` | `system`.
    pub role_hint: RoleHint,
    /// Extracted displayable prose (user prompt, assistant text, system notice).
    pub text: Option<String>,
    /// Extracted thinking/reasoning text (also emitted as `thinking.settled`).
    pub thinking: Option<String>,
    /// Human summary of tool activity, if any (informational; the raw content
    /// keeps the full payload when the projection falls back).
    pub tool_summary: Option<String>,
    /// Replay events in transcript order (deterministic ids, origin replay).
    pub events: Vec<BerryEvent>,
    /// Projection `messages.content`: `{"type":"text","text": ...}` when prose
    /// was extracted, otherwise `{"type":"legacy","raw": <original>}`.
    pub content: Value,
    /// Legacy family the payload was recognised as.
    pub kind: LegacyKind,
    /// True when no prose was extracted and `content` is the raw fallback.
    pub raw_fallback: bool,
}

struct Ctx<'a> {
    session_id: &'a str,
    message_id: &'a str,
    created_at: i64,
}

#[derive(Default)]
struct Draft {
    role: Option<RoleHint>,
    text_parts: Vec<String>,
    thinking_parts: Vec<String>,
    tool_summaries: Vec<String>,
    events: Vec<BerryEvent>,
    kind: LegacyKind,
}

/// Decode one legacy message. `session_id` / `message_id` are the legacy row
/// ids and `created_at` is the legacy row timestamp (used as event
/// `timestamp`).
pub fn decode_message(
    session_id: &str,
    message_id: &str,
    created_at: i64,
    content: &Value,
) -> DecodedMessage {
    let ctx = Ctx {
        session_id,
        message_id,
        created_at,
    };
    let mut draft = Draft::default();
    let (outer_role, inner) = match unwrap_role_wrapped(content) {
        Some((role, inner)) => (Some(role), inner),
        None => (None, content),
    };
    decode_inner(inner, outer_role, &ctx, true, &mut draft);
    finish(content, draft)
}

fn finish(orig: &Value, draft: Draft) -> DecodedMessage {
    let role_hint = draft.role.unwrap_or(RoleHint::Assistant);
    let text = join_parts(draft.text_parts);
    let thinking = join_parts(draft.thinking_parts);
    let tool_summary = if draft.tool_summaries.is_empty() {
        None
    } else {
        Some(draft.tool_summaries.join(", "))
    };
    let raw_fallback = text.is_none();
    let content = match &text {
        Some(t) => json!({"type": "text", "text": t}),
        None => json!({"type": "legacy", "raw": orig}),
    };
    DecodedMessage {
        role_hint,
        text,
        thinking,
        tool_summary,
        events: draft.events,
        content,
        kind: draft.kind,
        raw_fallback,
    }
}

fn unwrap_role_wrapped(value: &Value) -> Option<(&str, &Value)> {
    fn as_record(v: &Value) -> Option<(&str, &Value)> {
        let o = v.as_object()?;
        let role = o.get("role")?.as_str()?;
        let content = o.get("content")?;
        Some((role, content))
    }
    if let Some(record) = as_record(value) {
        return Some(record);
    }
    let o = value.as_object()?;
    if let Some(record) = o.get("message").and_then(as_record) {
        return Some(record);
    }
    if let Some(record) = o
        .get("data")
        .and_then(|data| data.get("message"))
        .and_then(as_record)
    {
        return Some(record);
    }
    if let Some(record) = o
        .get("payload")
        .and_then(|payload| payload.get("message"))
        .and_then(as_record)
    {
        return Some(record);
    }
    None
}

fn is_user_role(role: Option<&str>) -> bool {
    role.is_some_and(|r| r.eq_ignore_ascii_case("user"))
}

fn is_agent_role(role: Option<&str>) -> bool {
    role.is_some_and(|r| r.eq_ignore_ascii_case("agent") || r.eq_ignore_ascii_case("assistant"))
}

fn fallback_role(role: Option<&str>) -> RoleHint {
    match role {
        Some(r) if r.eq_ignore_ascii_case("user") => RoleHint::User,
        Some(r) if r.eq_ignore_ascii_case("system") => RoleHint::System,
        _ => RoleHint::Assistant,
    }
}

fn decode_inner(
    inner: &Value,
    outer_role: Option<&str>,
    ctx: &Ctx,
    allow_text_events: bool,
    draft: &mut Draft,
) {
    if let Some(obj) = inner.as_object() {
        if let Some(ty) = obj.get("type").and_then(Value::as_str) {
            match ty {
                "output" => {
                    decode_output(inner, ctx, allow_text_events, draft);
                    return;
                }
                "codex" => {
                    draft.kind = LegacyKind::Codex;
                    if let Some(data) = obj.get("data") {
                        decode_codex_payload(data, ctx, allow_text_events, draft);
                    } else {
                        draft.role = Some(fallback_role(outer_role));
                    }
                    return;
                }
                "event" => {
                    draft.kind = LegacyKind::Event;
                    if let Some(data) = obj.get("data").or_else(|| obj.get("event")) {
                        decode_event_payload(data, ctx, allow_text_events, draft);
                    } else {
                        draft.role = Some(fallback_role(outer_role));
                    }
                    return;
                }
                "text" => {
                    if let Some(text) = obj.get("text").and_then(Value::as_str).and_then(non_empty)
                    {
                        draft.kind = LegacyKind::RoleText;
                        if is_user_role(outer_role) {
                            draft.role = Some(RoleHint::User);
                            draft.text_parts.push(text);
                        } else {
                            draft.role = Some(RoleHint::Assistant);
                            draft.text_parts.push(text.clone());
                            if allow_text_events {
                                emit_message_settled(ctx, &text, draft);
                            }
                        }
                        return;
                    }
                }
                _ if is_codex_payload_type(ty) => {
                    // Some AgentEvent payloads wrap the event under `event`
                    // (`{id, type: "message", event: {...}}`).
                    if let Some(event) = obj.get("event").filter(|e| e.is_object()) {
                        draft.kind = LegacyKind::Event;
                        decode_event_payload(event, ctx, allow_text_events, draft);
                        return;
                    }
                    decode_codex_payload(inner, ctx, allow_text_events, draft);
                    return;
                }
                _ => {}
            }
        }
        if is_user_role(outer_role)
            && let Some(text) = extract_user_text(inner)
        {
            draft.kind = LegacyKind::RoleText;
            draft.role = Some(RoleHint::User);
            draft.text_parts.push(text);
            return;
        }
        draft.role = Some(fallback_role(outer_role));
        return;
    }

    if let Some(s) = inner.as_str() {
        if is_user_role(outer_role)
            && let Some(text) = non_empty(s)
        {
            draft.kind = LegacyKind::RoleText;
            draft.role = Some(RoleHint::User);
            draft.text_parts.push(text);
            return;
        }
        if is_agent_role(outer_role)
            && let Some(text) = non_empty(s)
        {
            draft.kind = LegacyKind::RoleText;
            draft.role = Some(RoleHint::Assistant);
            draft.text_parts.push(text.clone());
            if allow_text_events {
                emit_message_settled(ctx, &text, draft);
            }
            return;
        }
        draft.role = Some(fallback_role(outer_role));
        return;
    }

    draft.role = Some(fallback_role(outer_role));
}

fn is_codex_payload_type(ty: &str) -> bool {
    matches!(
        ty,
        "message"
            | "reasoning"
            | "tool-call"
            | "tool-call-result"
            | "plan"
            | "plan_update"
            | "compact-summary"
            | "error"
            | "agent-run-start"
            | "agent-run-update"
            | "agent-run-trace"
            | "thread-goal-updated"
            | "thread_goal_updated"
            | "thread-goal-cleared"
            | "thread_goal_cleared"
            | "token_count"
            | "round-summary"
            | "generated-image"
            | "switch"
            | "permission-mode-changed"
            | "ready"
            | "abort-restore"
            | "modelError"
            | "modelErrorBridged"
    )
}

// ---------------------------------------------------------------------------
// output family
// ---------------------------------------------------------------------------

fn decode_output(inner: &Value, ctx: &Ctx, allow_text_events: bool, draft: &mut Draft) {
    draft.kind = LegacyKind::Output;
    let Some(data) = inner.get("data") else {
        draft.role.get_or_insert(RoleHint::Assistant);
        return;
    };
    let Some(obj) = data.as_object() else {
        draft.role.get_or_insert(RoleHint::Assistant);
        return;
    };
    let ty = obj.get("type").and_then(Value::as_str);

    match ty {
        Some("user") => {
            draft.role = Some(RoleHint::User);
            if truthy(obj.get("isSidechain")) || truthy(obj.get("isMeta")) {
                return;
            }
            let message = obj.get("message");
            let content = message
                .and_then(|m| m.get("content"))
                .or_else(|| message.filter(|m| !m.is_object()));
            if let Some(text) = content.and_then(extract_user_text) {
                draft.text_parts.push(text);
            }
            if let Some(blocks) = message
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                let mut tool_events = Vec::new();
                for (idx, block) in blocks.iter().enumerate() {
                    if block_type(block) == Some("tool_result") {
                        push_tool_result_events(block, ctx, idx, draft, &mut tool_events);
                    }
                }
                draft.events.extend(tool_events);
            }
        }
        Some("assistant") => {
            draft.role = Some(RoleHint::Assistant);
            if truthy(obj.get("isSidechain"))
                || truthy(obj.get("isMeta"))
                || truthy(obj.get("isCompactSummary"))
            {
                return;
            }
            let message = obj.get("message");
            if let Some(s) = message.and_then(Value::as_str) {
                if let Some(text) = non_empty(s) {
                    draft.text_parts.push(text.clone());
                    if allow_text_events {
                        emit_message_settled(ctx, &text, draft);
                    }
                }
            } else if let Some(content) = message.and_then(|m| m.get("content")) {
                match content {
                    Value::String(s) => {
                        if let Some(text) = non_empty(s) {
                            draft.text_parts.push(text.clone());
                            if allow_text_events {
                                emit_message_settled(ctx, &text, draft);
                            }
                        }
                    }
                    Value::Array(blocks) => {
                        collect_assistant_blocks(blocks, ctx, allow_text_events, draft);
                    }
                    _ => {}
                }
            }
        }
        Some("system") => {
            draft.role = Some(RoleHint::System);
            let subtype = obj.get("subtype").and_then(Value::as_str);
            let text = ["content", "message", "error", "result"]
                .iter()
                .find_map(|k| obj.get(*k).and_then(Value::as_str).and_then(non_empty));
            if let Some(text) = text {
                draft.text_parts.push(text);
            }
            if subtype == Some("api_error") {
                let message = obj
                    .get("error")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("message").and_then(Value::as_str))
                    .or_else(|| obj.get("content").and_then(Value::as_str))
                    .unwrap_or("api_error")
                    .to_string();
                emit_error_event(ctx, allow_text_events, "provider_error", message, draft);
            }
        }
        Some("result") => {
            draft.role = Some(RoleHint::System);
            if let Some(text) = obj
                .get("result")
                .and_then(Value::as_str)
                .and_then(non_empty)
            {
                draft.text_parts.push(text);
            }
            if truthy(obj.get("is_error")) {
                let message = obj
                    .get("result")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("turn failed")
                    .to_string();
                emit_error_event(ctx, allow_text_events, "provider_error", message, draft);
            }
        }
        Some("agy_message") => {
            draft.role = Some(RoleHint::Assistant);
            if let Some(text) = obj
                .get("content")
                .and_then(Value::as_str)
                .or_else(|| obj.get("message").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(text.clone());
                if allow_text_events {
                    emit_message_settled(ctx, &text, draft);
                }
            }
        }
        Some("agy_tool_action") => {
            draft.role = Some(RoleHint::Assistant);
            if let Some(name) = obj
                .get("tool")
                .and_then(Value::as_str)
                .or_else(|| obj.get("name").and_then(Value::as_str))
            {
                draft.tool_summaries.push(name.to_string());
            }
        }
        _ => {
            draft.role = Some(RoleHint::Assistant);
        }
    }
}

fn collect_assistant_blocks(
    blocks: &[Value],
    ctx: &Ctx,
    allow_text_events: bool,
    draft: &mut Draft,
) {
    let mut tool_events = Vec::new();
    let mut tool_summaries = Vec::new();
    for (idx, block) in blocks.iter().enumerate() {
        match block_type(block) {
            Some("text") => {
                if let Some(t) = block
                    .get("text")
                    .and_then(Value::as_str)
                    .and_then(non_empty)
                {
                    draft.text_parts.push(t);
                }
            }
            Some("thinking") => {
                if let Some(t) = block
                    .get("thinking")
                    .and_then(Value::as_str)
                    .or_else(|| block.get("text").and_then(Value::as_str))
                    .and_then(non_empty)
                {
                    draft.thinking_parts.push(t);
                }
            }
            Some("tool_use") => {
                let call_id = block
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("legacy-tool-{}-{}", ctx.message_id, idx + 1));
                let name = block
                    .get("name")
                    .and_then(Value::as_str)
                    .and_then(non_empty);
                if let Some(n) = &name {
                    tool_summaries.push(n.clone());
                }
                let input = block.get("input").cloned();
                tool_events.push(tool_event(
                    ctx,
                    &call_id,
                    name,
                    input,
                    None,
                    ToolStatus::InProgress,
                    None,
                    None,
                ));
            }
            Some("tool_result") => {
                push_tool_result_events(block, ctx, idx, draft, &mut tool_events);
            }
            _ => {}
        }
    }

    // Emit prose before tools so replay order matches the transcript:
    // assistant text/thinking then the tool calls it announced.
    if allow_text_events {
        if let Some(text) = join_parts(draft.text_parts.clone()) {
            emit_message_settled(ctx, &text, draft);
        }
        if let Some(thinking) = join_parts(draft.thinking_parts.clone()) {
            emit_thinking_settled(ctx, &thinking, draft);
        }
    }
    draft.events.extend(tool_events);
    draft.tool_summaries.extend(tool_summaries);
}

fn push_tool_result_events(
    block: &Value,
    ctx: &Ctx,
    idx: usize,
    draft: &mut Draft,
    out: &mut Vec<BerryEvent>,
) {
    let call_id = block
        .get("tool_use_id")
        .and_then(Value::as_str)
        .or_else(|| block.get("call_id").and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("legacy-tool-{}-{}", ctx.message_id, idx + 1));
    let is_error = truthy(block.get("is_error"));
    let content = block.get("content").cloned().unwrap_or(Value::Null);
    let output = tool_result_output(&content);
    let (status, error) = if is_error {
        (ToolStatus::Failed, Some(output_preview(&output)))
    } else {
        (ToolStatus::Completed, None)
    };
    draft.tool_summaries.push(format!(
        "tool {} {}",
        if is_error { "failed" } else { "result" },
        call_id
    ));
    out.push(tool_event(
        ctx,
        &call_id,
        None,
        None,
        Some(output),
        status,
        None,
        error,
    ));
}

// ---------------------------------------------------------------------------
// codex family
// ---------------------------------------------------------------------------

fn decode_codex_payload(data: &Value, ctx: &Ctx, allow_text_events: bool, draft: &mut Draft) {
    draft.kind = LegacyKind::Codex;
    let Some(obj) = data.as_object() else {
        draft.role.get_or_insert(RoleHint::Assistant);
        return;
    };
    let ty = obj.get("type").and_then(Value::as_str);

    match ty {
        Some("message") => {
            draft.role = Some(RoleHint::Assistant);
            if let Some(text) = obj
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| obj.get("text").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(text.clone());
                if allow_text_events {
                    emit_message_settled(ctx, &text, draft);
                }
            }
        }
        Some("reasoning") => {
            draft.role = Some(RoleHint::Assistant);
            if let Some(text) = obj
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| obj.get("text").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.thinking_parts.push(text.clone());
                if allow_text_events {
                    emit_thinking_settled(ctx, &text, draft);
                }
            }
        }
        Some("tool-call") => {
            draft.role = Some(RoleHint::Assistant);
            let Some(call_id) = obj
                .get("callId")
                .and_then(Value::as_str)
                .or_else(|| obj.get("call_id").and_then(Value::as_str))
                .or_else(|| obj.get("id").and_then(Value::as_str))
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
            else {
                return;
            };
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .or_else(|| obj.get("tool").and_then(Value::as_str))
                .and_then(non_empty);
            let title = obj
                .get("nativeTitle")
                .and_then(Value::as_str)
                .and_then(non_empty);
            let input = obj.get("input").cloned();
            let status = match obj.get("status").and_then(Value::as_str) {
                Some("completed") | Some("complete") => ToolStatus::Completed,
                Some("failed") | Some("error") => ToolStatus::Failed,
                Some("pending") => ToolStatus::Pending,
                Some("in_progress") | Some("inProgress") | Some("running") => {
                    ToolStatus::InProgress
                }
                _ => ToolStatus::InProgress,
            };
            if let Some(n) = &name {
                draft.tool_summaries.push(n.clone());
            } else {
                draft.tool_summaries.push(format!("tool {call_id}"));
            }
            // Tool events are always emitted, even inside a nested
            // agent-run-trace; only prose settlement is gated by `allow`.
            let error = if status == ToolStatus::Failed {
                Some("tool failed".to_string())
            } else {
                None
            };
            draft.events.push(tool_event(
                ctx, &call_id, name, input, None, status, title, error,
            ));
        }
        Some("tool-call-result") => {
            draft.role = Some(RoleHint::Assistant);
            let Some(call_id) = obj
                .get("callId")
                .and_then(Value::as_str)
                .or_else(|| obj.get("call_id").and_then(Value::as_str))
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
            else {
                return;
            };
            let output = obj.get("output").cloned().unwrap_or(Value::Null);
            let is_error = truthy(obj.get("is_error"))
                || truthy(obj.get("isError"))
                || obj.get("error").is_some_and(|e| !e.is_null());
            let (status, error) = if is_error {
                (ToolStatus::Failed, Some(output_preview(&output)))
            } else {
                (ToolStatus::Completed, None)
            };
            draft.tool_summaries.push(format!(
                "tool {} {}",
                if is_error { "failed" } else { "result" },
                call_id
            ));
            draft.events.push(tool_event(
                ctx,
                &call_id,
                None,
                None,
                Some(output),
                status,
                None,
                error,
            ));
        }
        Some("plan") | Some("plan_update") => {
            draft.role = Some(RoleHint::Assistant);
            if let Some(entries) = decode_plan_entries(data) {
                let count = entries.len();
                if !entries.is_empty() {
                    draft.tool_summaries.push(format!("plan ({count} items)"));
                    if allow_text_events {
                        let plan = PlanRecord {
                            plan_id: format!("legacy-{}", ctx.message_id),
                            kind: Some("todo_list".to_string()),
                            status: obj
                                .get("status")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            entries: Some(entries),
                            markdown: None,
                            source: Some(LEGACY_BACKEND.to_string()),
                            ..Default::default()
                        };
                        let payload = BerryEventPayload::PlanUpdated { plan };
                        draft.events.push(make_event(
                            ctx,
                            ctx.message_id,
                            Channel::State,
                            payload,
                            None,
                        ));
                    }
                }
            }
        }
        Some("compact-summary") => {
            draft.role = Some(RoleHint::System);
            if let Some(summary) = obj
                .get("summary")
                .and_then(Value::as_str)
                .or_else(|| obj.get("message").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(summary.clone());
                if allow_text_events {
                    emit_compaction_summary(ctx, summary, draft);
                }
            }
        }
        Some("error") => {
            draft.role = Some(RoleHint::System);
            if let Some(message) = obj
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| obj.get("error").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(message.clone());
                emit_error_event(ctx, allow_text_events, "legacy_error", message, draft);
            }
        }
        Some("agent-run-trace") => {
            draft.role = Some(RoleHint::Assistant);
            let agent_id = obj.get("agentId").and_then(Value::as_str);
            let before = draft.tool_summaries.len();
            if let Some(nested) = obj.get("message") {
                decode_inner(nested, Some("agent"), ctx, false, draft);
            }
            if draft.tool_summaries.len() == before
                && let Some(agent_id) = agent_id
            {
                draft.tool_summaries.push(format!("agent run {agent_id}"));
            }
        }
        Some("agent-run-start") | Some("agent-run-update") => {
            draft.role = Some(RoleHint::Assistant);
            let summary = ["summary", "statusText", "activity", "status"]
                .iter()
                .find_map(|k| obj.get(*k).and_then(Value::as_str))
                .and_then(non_empty)
                .unwrap_or_else(|| "agent run".to_string());
            draft.tool_summaries.push(summary);
        }
        Some("thread-goal-updated") | Some("thread_goal_updated") => {
            draft.role = Some(RoleHint::Assistant);
            let goal_obj = obj.get("goal").and_then(Value::as_object);
            if let Some(goal_obj) = goal_obj
                && let Some(objective) = ["objective", "text", "title"]
                    .iter()
                    .find_map(|k| goal_obj.get(*k).and_then(Value::as_str))
                    .and_then(non_empty)
            {
                draft.tool_summaries.push(format!("goal: {objective}"));
                if allow_text_events {
                    let goal_id = ["goalId", "goal_id", "id"]
                        .iter()
                        .find_map(|k| goal_obj.get(*k).and_then(Value::as_str))
                        .or_else(|| obj.get("thread_id").and_then(Value::as_str))
                        .or_else(|| obj.get("threadId").and_then(Value::as_str))
                        .unwrap_or(ctx.message_id)
                        .to_string();
                    let status = map_goal_status(goal_obj.get("status").and_then(Value::as_str));
                    let goal = GoalRecord {
                        goal_id,
                        thread_id: obj
                            .get("thread_id")
                            .and_then(Value::as_str)
                            .or_else(|| obj.get("threadId").and_then(Value::as_str))
                            .map(str::to_string),
                        objective,
                        status,
                        origin: Some(LEGACY_BACKEND.to_string()),
                        created_at: goal_obj.get("createdAt").and_then(Value::as_i64),
                        updated_at: goal_obj.get("updatedAt").and_then(Value::as_i64),
                        ..Default::default()
                    };
                    let payload = BerryEventPayload::GoalUpdated { goal };
                    draft.events.push(make_event(
                        ctx,
                        ctx.message_id,
                        Channel::State,
                        payload,
                        None,
                    ));
                }
            }
        }
        Some("thread-goal-cleared") | Some("thread_goal_cleared") => {
            draft.role = Some(RoleHint::Assistant);
            draft.tool_summaries.push("goal cleared".to_string());
            if allow_text_events {
                let goal_id = obj
                    .get("goalId")
                    .and_then(Value::as_str)
                    .or_else(|| obj.get("goal_id").and_then(Value::as_str))
                    .or_else(|| obj.get("threadId").and_then(Value::as_str))
                    .or_else(|| obj.get("thread_id").and_then(Value::as_str))
                    .map(str::to_string);
                let payload = BerryEventPayload::GoalCleared {
                    goal_id,
                    reason: Some("legacy_clear".to_string()),
                };
                draft.events.push(make_event(
                    ctx,
                    ctx.message_id,
                    Channel::State,
                    payload,
                    None,
                ));
            }
        }
        Some("token_count") => {
            draft.role = Some(RoleHint::Assistant);
            draft.tool_summaries.push("token usage".to_string());
        }
        Some("round-summary") => {
            draft.role = Some(RoleHint::Assistant);
            draft.tool_summaries.push("round summary".to_string());
        }
        Some("generated-image") => {
            draft.role = Some(RoleHint::Assistant);
            let label = obj
                .get("fileName")
                .and_then(Value::as_str)
                .or_else(|| obj.get("imageId").and_then(Value::as_str))
                .unwrap_or("image");
            draft.tool_summaries.push(format!("image {label}"));
        }
        Some("abort-restore") => {
            draft.role = Some(RoleHint::System);
            if let Some(text) = obj.get("text").and_then(Value::as_str).and_then(non_empty) {
                draft.text_parts.push(text);
            }
        }
        Some("modelError") => {
            draft.role = Some(RoleHint::System);
            if let Some(text) = obj
                .get("rawSnippet")
                .and_then(Value::as_str)
                .or_else(|| obj.get("message").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(text.clone());
                emit_error_event(ctx, allow_text_events, "provider_error", text, draft);
            }
        }
        Some("switch")
        | Some("permission-mode-changed")
        | Some("ready")
        | Some("modelErrorBridged") => {
            draft.role = Some(RoleHint::System);
            draft
                .tool_summaries
                .push(format!("event {}", ty.unwrap_or("unknown")));
        }
        _ => {
            draft.role = Some(RoleHint::Assistant);
        }
    }
}

fn decode_plan_entries(data: &Value) -> Option<Vec<PlanEntry>> {
    let entries = ["entries", "plan", "update", "items", "steps"]
        .iter()
        .find_map(|k| data.get(*k).and_then(Value::as_array))?;
    let mut out = Vec::new();
    for (idx, item) in entries.iter().enumerate() {
        if let Some(s) = item.as_str() {
            if !s.trim().is_empty() {
                out.push(PlanEntry {
                    id: Some((idx + 1).to_string()),
                    content: s.to_string(),
                    ..Default::default()
                });
            }
            continue;
        }
        let Some(obj) = item.as_object() else {
            continue;
        };
        let content = ["content", "text", "step", "title", "description"]
            .iter()
            .find_map(|k| obj.get(*k).and_then(Value::as_str))
            .unwrap_or_default()
            .to_string();
        if content.is_empty() {
            continue;
        }
        out.push(PlanEntry {
            id: obj
                .get("id")
                .map(value_to_string)
                .or_else(|| Some((idx + 1).to_string())),
            content,
            status: obj
                .get("status")
                .and_then(Value::as_str)
                .map(str::to_string),
            priority: obj
                .get("priority")
                .and_then(Value::as_str)
                .map(str::to_string),
            active_form: obj
                .get("activeForm")
                .and_then(Value::as_str)
                .or_else(|| obj.get("active_form").and_then(Value::as_str))
                .map(str::to_string),
        });
    }
    Some(out)
}

fn map_goal_status(raw: Option<&str>) -> GoalStatus {
    match raw.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("paused") => GoalStatus::Paused,
        Some("blocked") => GoalStatus::Blocked,
        Some("usage_limited")
        | Some("usage-limited")
        | Some("usagelimited")
        | Some("limited_by_usage") => GoalStatus::UsageLimited,
        Some("budget_limited")
        | Some("budget-limited")
        | Some("budgetlimited")
        | Some("limited_by_budget") => GoalStatus::BudgetLimited,
        Some("complete") | Some("completed") => GoalStatus::Complete,
        _ => GoalStatus::Active,
    }
}

// ---------------------------------------------------------------------------
// event family (AgentEvent)
// ---------------------------------------------------------------------------

fn decode_event_payload(data: &Value, ctx: &Ctx, allow_text_events: bool, draft: &mut Draft) {
    draft.kind = LegacyKind::Event;
    let ev = if data.get("type").and_then(Value::as_str).is_none() {
        if let Some(event) = data.get("event").filter(|e| e.is_object()) {
            event
        } else if let Some(inner) = data.get("data").filter(|e| e.is_object()) {
            inner
        } else {
            data
        }
    } else {
        data
    };
    let Some(obj) = ev.as_object() else {
        draft.role.get_or_insert(RoleHint::System);
        return;
    };
    let ty = obj.get("type").and_then(Value::as_str);

    match ty {
        Some("message") => {
            draft.role = Some(RoleHint::Assistant);
            if let Some(text) = obj
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| obj.get("text").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(text.clone());
                if allow_text_events {
                    emit_message_settled(ctx, &text, draft);
                }
            }
        }
        Some("error") => {
            draft.role = Some(RoleHint::System);
            if let Some(message) = obj
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| obj.get("error").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(message.clone());
                emit_error_event(ctx, allow_text_events, "legacy_error", message, draft);
            }
        }
        Some("compact-summary") => {
            draft.role = Some(RoleHint::System);
            if let Some(summary) = obj
                .get("summary")
                .and_then(Value::as_str)
                .or_else(|| obj.get("message").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(summary.clone());
                if allow_text_events {
                    emit_compaction_summary(ctx, summary, draft);
                }
            }
        }
        Some("abort-restore") => {
            draft.role = Some(RoleHint::System);
            if let Some(text) = obj.get("text").and_then(Value::as_str).and_then(non_empty) {
                draft.text_parts.push(text);
            }
        }
        Some("modelError") => {
            draft.role = Some(RoleHint::System);
            if let Some(text) = obj
                .get("rawSnippet")
                .and_then(Value::as_str)
                .or_else(|| obj.get("message").and_then(Value::as_str))
                .and_then(non_empty)
            {
                draft.text_parts.push(text.clone());
                let kind = obj
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("provider_error");
                emit_error_event(ctx, allow_text_events, kind, text, draft);
            }
        }
        Some(other) if is_codex_payload_type(other) => {
            // Some AgentEvent rows wrap a generic agent payload directly.
            decode_codex_payload(ev, ctx, allow_text_events, draft);
        }
        Some(other) => {
            draft.role = Some(RoleHint::System);
            draft.tool_summaries.push(format!("event {other}"));
        }
        None => {
            draft.role = Some(RoleHint::System);
        }
    }
}

// ---------------------------------------------------------------------------
// Event builders
// ---------------------------------------------------------------------------

fn make_event(
    ctx: &Ctx,
    event_key: &str,
    channel: Channel,
    payload: BerryEventPayload,
    correlation_id: Option<String>,
) -> BerryEvent {
    let event_type = payload.type_name();
    let event_id = derive_event_id(&EventIdInput {
        session_id: ctx.session_id,
        // Legacy events have no stable agent identity; keeping this NULL keeps
        // the id stable even if session metadata is later corrected.
        agent: None,
        native_session_id: None,
        native_turn_id: None,
        native_item_id: Some(event_key),
        event_type,
        revision: None,
    });
    BerryEvent {
        schema_version: BERRY_EVENT_SCHEMA_VERSION,
        event_id,
        session_id: ctx.session_id.to_string(),
        turn_id: None,
        epoch: None,
        seq: None,
        timestamp: ctx.created_at,
        source_seq: None,
        ingested_at: None,
        source: EventSource {
            kind: SourceKind::Agent,
            agent: Some(LEGACY_AGENT.to_string()),
            backend: Some(LEGACY_BACKEND.to_string()),
            native_item_id: Some(ctx.message_id.to_string()),
            ..Default::default()
        },
        parent_event_id: None,
        correlation_id,
        channel,
        origin: Some(Origin::Replay),
        payload,
    }
}

fn emit_message_settled(ctx: &Ctx, text: &str, draft: &mut Draft) {
    let payload = BerryEventPayload::MessageSettled {
        stream: StreamRef::text(format!("legacy-{}", ctx.message_id)),
        item_id: Some(ctx.message_id.to_string()),
        final_text: text.to_string(),
        supersedes_stream_id: None,
    };
    draft.events.push(make_event(
        ctx,
        ctx.message_id,
        Channel::Transcript,
        payload,
        None,
    ));
}

fn emit_thinking_settled(ctx: &Ctx, text: &str, draft: &mut Draft) {
    let payload = BerryEventPayload::ThinkingSettled {
        stream: StreamRef::reasoning(format!("legacy-{}-thinking", ctx.message_id)),
        item_id: Some(ctx.message_id.to_string()),
        final_text: text.to_string(),
        supersedes_stream_id: None,
    };
    draft.events.push(make_event(
        ctx,
        ctx.message_id,
        Channel::Transcript,
        payload,
        None,
    ));
}

fn emit_compaction_summary(ctx: &Ctx, summary: String, draft: &mut Draft) {
    let payload = BerryEventPayload::CompactionSummary {
        compaction_id: Some(format!("legacy-{}", ctx.message_id)),
        summary,

        model: None,
        provider: None,
        usage: None,
        max_tokens: None,
        shadowed_range: None,
        shadowed_seqs: None,
        source_command_id: None,
    };
    draft.events.push(make_event(
        ctx,
        ctx.message_id,
        Channel::State,
        payload,
        None,
    ));
}

fn emit_error_event(ctx: &Ctx, allow: bool, kind: &str, message: String, draft: &mut Draft) {
    if !allow {
        return;
    }
    let payload = BerryEventPayload::ErrorOccurred {
        error: ErrorRecord {
            id: format!("legacy-{}", ctx.message_id),
            kind: kind.to_string(),
            message,
            source: Some(LEGACY_BACKEND.to_string()),
            ..Default::default()
        },
    };
    draft.events.push(make_event(
        ctx,
        ctx.message_id,
        Channel::Transcript,
        payload,
        None,
    ));
}

#[allow(clippy::too_many_arguments)]
fn tool_event(
    ctx: &Ctx,
    call_id: &str,
    name: Option<String>,
    input: Option<Value>,
    output: Option<Value>,
    status: ToolStatus,
    title: Option<String>,
    error: Option<String>,
) -> BerryEvent {
    let kind = name
        .as_deref()
        .map(infer_tool_kind)
        .unwrap_or(ToolKind::Other);
    let record = ToolCallRecord {
        call_id: call_id.to_string(),
        native_call_id: Some(call_id.to_string()),
        name: name.clone(),
        native_name: name,
        title,
        kind,
        status,
        input,
        output,
        error,
        ..Default::default()
    };
    let payload = match status {
        ToolStatus::Completed => BerryEventPayload::ToolCompleted { tool: record },
        ToolStatus::Failed => BerryEventPayload::ToolFailed { tool: record },
        _ => BerryEventPayload::ToolStarted { tool: record },
    };
    let key = format!("{}:{}", ctx.message_id, call_id);
    make_event(
        ctx,
        &key,
        Channel::Transcript,
        payload,
        Some(call_id.to_string()),
    )
}

fn infer_tool_kind(name: &str) -> ToolKind {
    let n = name.to_ascii_lowercase();
    match n.as_str() {
        "read" | "read_file" | "view" | "readfile" => ToolKind::Read,
        "edit" | "edit_file" | "apply_patch" | "multiedit" | "str_replace_editor" => ToolKind::Edit,
        "write" | "write_file" | "create_file" => ToolKind::Write,
        "delete" | "delete_file" => ToolKind::Delete,
        "move" | "rename" => ToolKind::Move,
        "glob" | "grep" | "search" | "find" | "ripgrep" | "web_search" | "websearch" => {
            ToolKind::Search
        }
        "bash" | "shell" | "exec" | "execute" | "run_command" | "command" | "terminal"
        | "codexbash" => ToolKind::Execute,
        "webfetch" | "fetch" | "http" => ToolKind::Fetch,
        "task" | "agent" | "subagent" => ToolKind::Subagent,
        "switch_mode" => ToolKind::SwitchMode,
        _ if n.starts_with("task:") || n.starts_with("agent:") => ToolKind::Subagent,
        _ => ToolKind::Other,
    }
}

// ---------------------------------------------------------------------------
// Small extraction helpers
// ---------------------------------------------------------------------------

fn block_type(block: &Value) -> Option<&str> {
    block.get("type").and_then(Value::as_str)
}

pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().is_some_and(|v| v != 0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Null) | None => false,
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

pub(crate) fn non_empty(value: &str) -> Option<String> {
    if value.trim().is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

pub(crate) fn join_parts(parts: Vec<String>) -> Option<String> {
    let kept: Vec<String> = parts.into_iter().filter(|p| !p.trim().is_empty()).collect();
    if kept.is_empty() {
        None
    } else if kept.len() == 1 {
        Some(kept.into_iter().next().unwrap())
    } else {
        Some(kept.join("\n"))
    }
}

/// Extract prose from a user-side content value: a string, an array of blocks
/// (`{type: "text", text: ...}`), or a single `{type: "text", text: ...}` block.
fn extract_user_text(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => non_empty(s),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(s) = item.as_str() {
                    if !s.is_empty() {
                        parts.push(s.to_string());
                    }
                    continue;
                }
                if (block_type(item) == Some("text") || block_type(item).is_none())
                    && let Some(t) = item.get("text").and_then(Value::as_str)
                    && !t.is_empty()
                {
                    parts.push(t.to_string());
                }
            }
            join_parts(parts)
        }
        Value::Object(obj) => {
            if block_type(content) == Some("text") || block_type(content).is_none() {
                obj.get("text").and_then(Value::as_str).and_then(non_empty)
            } else {
                None
            }
        }
        _ => None,
    }
}

pub(crate) fn tool_result_output(content: &Value) -> Value {
    match content {
        Value::String(s) => Value::String(s.clone()),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(o) = item.as_object() {
                    if o.get("type").and_then(Value::as_str) == Some("text")
                        && let Some(t) = o.get("text").and_then(Value::as_str)
                    {
                        parts.push(t.to_string());
                    }
                } else if let Some(s) = item.as_str() {
                    parts.push(s.to_string());
                }
            }
            if parts.is_empty() {
                content.clone()
            } else {
                Value::String(parts.join("\n"))
            }
        }
        other => other.clone(),
    }
}

pub(crate) fn output_preview(output: &Value) -> String {
    let text = match output {
        Value::String(s) => s.clone(),
        Value::Null => "tool failed".to_string(),
        other => other.to_string(),
    };
    let mut out: String = text.chars().take(2000).collect();
    if text.chars().count() > 2000 {
        out.push('…');
    }
    out
}

fn value_to_string(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        BerryEventPayload, Channel, EventIdInput, Origin, SourceKind, StreamKind, ToolKind,
        ToolStatus, derive_event_id,
    };
    use serde_json::json;

    fn corrected_expected_id(session: &str, key: &str, event_type: &str) -> String {
        derive_event_id(&EventIdInput {
            session_id: session,
            agent: None,
            native_session_id: None,
            native_turn_id: None,
            native_item_id: Some(key),
            event_type,
            revision: None,
        })
    }

    #[test]
    fn decodes_output_assistant_text_thinking_and_tool_use() {
        let content = json!({
            "role": "agent",
            "content": {
                "type": "output",
                "data": {
                    "type": "assistant",
                    "message": {
                        "role": "assistant",
                        "content": [
                            {"type": "text", "text": "Hello"},
                            {"type": "text", "text": "World"},
                            {"type": "thinking", "thinking": "let me think"},
                            {"type": "tool_use", "id": "tu_1", "name": "Read", "input": {"file_path": "/a"}}
                        ]
                    }
                }
            },
            "meta": {"sentFrom": "cli"}
        });

        let decoded = decode_message("sess-1", "msg-1", 1_700_000_000_000, &content);
        assert_eq!(decoded.role_hint, RoleHint::Assistant);
        assert_eq!(decoded.text.as_deref(), Some("Hello\nWorld"));
        assert_eq!(decoded.thinking.as_deref(), Some("let me think"));
        assert_eq!(decoded.kind, LegacyKind::Output);
        assert!(!decoded.raw_fallback);
        assert_eq!(
            decoded.content,
            json!({"type": "text", "text": "Hello\nWorld"})
        );
        assert_eq!(decoded.tool_summary.as_deref(), Some("Read"));

        assert_eq!(decoded.events.len(), 3);
        // 1) message.settled
        let settled = &decoded.events[0];
        assert_eq!(settled.event_type(), "message.settled");
        assert_eq!(settled.origin, Some(Origin::Replay));
        assert_eq!(settled.channel, Channel::Transcript);
        assert_eq!(settled.timestamp, 1_700_000_000_000);
        assert_eq!(settled.source.kind, SourceKind::Agent);
        assert_eq!(settled.source.agent.as_deref(), Some("legacy"));
        assert_eq!(settled.source.backend.as_deref(), Some("legacy-sqlite"));
        assert_eq!(settled.source.native_item_id.as_deref(), Some("msg-1"));
        assert_eq!(
            settled.event_id,
            corrected_expected_id("sess-1", "msg-1", "message.settled")
        );
        match &settled.payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                assert_eq!(stream.stream_id, "legacy-msg-1");
                assert_eq!(stream.kind, StreamKind::Text);
                assert_eq!(item_id.as_deref(), Some("msg-1"));
                assert_eq!(final_text, "Hello\nWorld");
                assert!(supersedes_stream_id.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        // 2) thinking.settled
        let thinking = &decoded.events[1];
        assert_eq!(thinking.event_type(), "thinking.settled");
        assert_eq!(thinking.origin, Some(Origin::Replay));
        assert_eq!(
            thinking.event_id,
            corrected_expected_id("sess-1", "msg-1", "thinking.settled")
        );
        match &thinking.payload {
            BerryEventPayload::ThinkingSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.kind, StreamKind::Reasoning);
                assert_eq!(stream.stream_id, "legacy-msg-1-thinking");
                assert_eq!(final_text, "let me think");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        // 3) tool.started
        let tool = &decoded.events[2];
        assert_eq!(tool.event_type(), "tool.started");
        assert_eq!(tool.origin, Some(Origin::Replay));
        assert_eq!(tool.channel, Channel::Transcript);
        assert_eq!(tool.correlation_id.as_deref(), Some("tu_1"));
        assert_eq!(
            tool.event_id,
            corrected_expected_id("sess-1", "msg-1:tu_1", "tool.started")
        );
        match &tool.payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "tu_1");
                assert_eq!(tool.name.as_deref(), Some("Read"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"file_path": "/a"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // Deterministic across calls.
        let again = decode_message("sess-1", "msg-1", 1_700_000_000_000, &content);
        let ids: Vec<&str> = decoded.events.iter().map(|e| e.event_id.as_str()).collect();
        let ids_again: Vec<&str> = again.events.iter().map(|e| e.event_id.as_str()).collect();
        assert_eq!(ids, ids_again);
    }

    #[test]
    fn decodes_output_user_text_and_tool_result() {
        let user = json!({"role": "user", "content": {"type": "text", "text": "Hi there"}});
        let decoded = decode_message("sess-1", "u-1", 100, &user);
        assert_eq!(decoded.role_hint, RoleHint::User);
        assert_eq!(decoded.text.as_deref(), Some("Hi there"));
        assert_eq!(decoded.content, json!({"type": "text", "text": "Hi there"}));
        assert!(decoded.events.is_empty());
        assert!(!decoded.raw_fallback);

        let tool_result = json!({
            "role": "agent",
            "content": {
                "type": "output",
                "data": {
                    "type": "user",
                    "message": {
                        "role": "user",
                        "content": [{
                            "type": "tool_result",
                            "tool_use_id": "tu_1",
                            "content": [{"type": "text", "text": "file body"}],
                            "is_error": false
                        }]
                    }
                }
            }
        });
        let decoded = decode_message("sess-1", "r-1", 200, &tool_result);
        assert_eq!(decoded.role_hint, RoleHint::User);
        assert!(decoded.text.is_none());
        assert!(decoded.raw_fallback);
        assert_eq!(
            decoded.content,
            json!({"type": "legacy", "raw": tool_result})
        );
        assert_eq!(decoded.events.len(), 1);
        match &decoded.events[0].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "tu_1");
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(Value::String("file body".into())));
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let failed = json!({
            "role": "agent",
            "content": {
                "type": "output",
                "data": {
                    "type": "user",
                    "message": {
                        "role": "user",
                        "content": [{
                            "type": "tool_result",
                            "tool_use_id": "tu_2",
                            "content": "boom",
                            "is_error": true
                        }]
                    }
                }
            }
        });
        let decoded = decode_message("sess-1", "r-2", 300, &failed);
        assert_eq!(decoded.events.len(), 1);
        match &decoded.events[0].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "tu_2");
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.error.as_deref(), Some("boom"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
    }

    #[test]
    fn decodes_codex_family_payloads() {
        // message
        let msg = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {"type": "message", "message": "Codex answer", "id": "s1"}}
        });
        let decoded = decode_message("sess", "m-msg", 1000, &msg);
        assert_eq!(decoded.role_hint, RoleHint::Assistant);
        assert_eq!(decoded.text.as_deref(), Some("Codex answer"));
        assert_eq!(
            decoded.content,
            json!({"type": "text", "text": "Codex answer"})
        );
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "message.settled");
        assert_eq!(decoded.events[0].origin, Some(Origin::Replay));

        // reasoning
        let reasoning = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {"type": "reasoning", "message": "Codex thinks", "id": "r1"}}
        });
        let decoded = decode_message("sess", "m-reasoning", 1001, &reasoning);
        assert!(decoded.text.is_none());
        assert_eq!(decoded.thinking.as_deref(), Some("Codex thinks"));
        assert!(decoded.raw_fallback);
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "thinking.settled");

        // tool-call
        let call = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {
                "type": "tool-call", "name": "Bash", "callId": "c1",
                "input": {"cmd": "ls"}, "status": "in_progress"
            }}
        });
        let decoded = decode_message("sess", "m-call", 1002, &call);
        assert_eq!(decoded.tool_summary.as_deref(), Some("Bash"));
        assert_eq!(decoded.events.len(), 1);
        match &decoded.events[0].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "c1");
                assert_eq!(tool.name.as_deref(), Some("Bash"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"cmd": "ls"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // tool-call-result
        let result = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {"type": "tool-call-result", "callId": "c1", "output": "ok"}}
        });
        let decoded = decode_message("sess", "m-result", 1003, &result);
        assert_eq!(decoded.events.len(), 1);
        match &decoded.events[0].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "c1");
                assert_eq!(tool.output, Some(Value::String("ok".into())));
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // plan
        let plan = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {
                "type": "plan",
                "entries": [
                    {"content": "Step 1", "status": "pending", "priority": "high"},
                    {"content": "Step 2", "status": "completed", "priority": "low"}
                ]
            }}
        });
        let decoded = decode_message("sess", "m-plan", 1004, &plan);
        assert!(decoded.text.is_none());
        assert!(
            decoded
                .tool_summary
                .as_deref()
                .unwrap()
                .contains("plan (2 items)")
        );
        assert_eq!(decoded.events.len(), 1);
        match &decoded.events[0].payload {
            BerryEventPayload::PlanUpdated { plan } => {
                assert_eq!(plan.plan_id, "legacy-m-plan");
                assert_eq!(plan.entries.as_ref().unwrap().len(), 2);
                assert_eq!(plan.entries.as_ref().unwrap()[0].content, "Step 1");
                assert_eq!(
                    plan.entries.as_ref().unwrap()[1].status.as_deref(),
                    Some("completed")
                );
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(decoded.events[0].channel, Channel::State);

        // compact summary
        let compact = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {"type": "compact-summary", "summary": "condensed"}}
        });
        let decoded = decode_message("sess", "m-compact", 1005, &compact);
        assert_eq!(decoded.role_hint, RoleHint::System);
        assert_eq!(decoded.text.as_deref(), Some("condensed"));
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "context.compaction.summary");
    }

    #[test]
    fn decodes_event_family_messages() {
        let content = json!({
            "role": "agent",
            "content": {
                "id": "evt-1",
                "type": "event",
                "data": {"type": "message", "message": "Notice text"}
            }
        });
        let decoded = decode_message("sess", "m-evt", 2000, &content);
        assert_eq!(decoded.role_hint, RoleHint::Assistant);
        assert_eq!(decoded.text.as_deref(), Some("Notice text"));
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "message.settled");
        match &decoded.events[0].payload {
            BerryEventPayload::MessageSettled { final_text, .. } => {
                assert_eq!(final_text, "Notice text")
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // Alternate wrapper: `event` key instead of `data`.
        let alt = json!({
            "role": "agent",
            "content": {"id": "evt-2", "type": "event", "event": {"type": "message", "message": "Alt text"}}
        });
        let decoded = decode_message("sess", "m-evt2", 2001, &alt);
        assert_eq!(decoded.text.as_deref(), Some("Alt text"));
        assert_eq!(decoded.events.len(), 1);

        // AgentEvent-style wrapper: `{id, type, event: {...}}`.
        let wrapped = json!({
            "role": "agent",
            "content": {"id": "evt-2b", "type": "message", "event": {"type": "message", "message": "Wrapped text"}}
        });
        let decoded = decode_message("sess", "m-evt2b", 2002, &wrapped);
        assert_eq!(decoded.role_hint, RoleHint::Assistant);
        assert_eq!(decoded.text.as_deref(), Some("Wrapped text"));
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "message.settled");

        // Compact summary in the event family.
        let compact = json!({
            "role": "agent",
            "content": {"id": "evt-3", "type": "event", "data": {"type": "compact-summary", "summary": "prev work"}}
        });
        let decoded = decode_message("sess", "m-evt3", 2002, &compact);
        assert_eq!(decoded.role_hint, RoleHint::System);
        assert_eq!(decoded.text.as_deref(), Some("prev work"));
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "context.compaction.summary");
    }

    #[test]
    fn unknown_and_unparseable_payloads_fall_back_to_raw() {
        let unknown = json!({"foo": "bar", "n": 1});
        let decoded = decode_message("sess", "m-unk", 3000, &unknown);
        assert_eq!(decoded.role_hint, RoleHint::Assistant);
        assert!(decoded.text.is_none());
        assert!(decoded.raw_fallback);
        assert_eq!(decoded.kind, LegacyKind::Unknown);
        assert!(decoded.events.is_empty());
        assert_eq!(decoded.content, json!({"type": "legacy", "raw": unknown}));

        let plain = Value::String("not json at all".into());
        let decoded = decode_message("sess", "m-plain", 3001, &plain);
        assert!(decoded.raw_fallback);
        assert_eq!(decoded.content, json!({"type": "legacy", "raw": plain}));

        let user_unknown = json!({"role": "user", "content": {"weird": true}});
        let decoded = decode_message("sess", "m-uunk", 3002, &user_unknown);
        assert_eq!(decoded.role_hint, RoleHint::User);
        assert!(decoded.raw_fallback);
        assert_eq!(
            decoded.content,
            json!({"type": "legacy", "raw": user_unknown})
        );

        let agent_string = json!({"role": "agent", "content": "plain assistant"});
        let decoded = decode_message("sess", "m-str", 3003, &agent_string);
        assert_eq!(decoded.role_hint, RoleHint::Assistant);
        assert_eq!(decoded.text.as_deref(), Some("plain assistant"));
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "message.settled");
    }

    #[test]
    fn tool_started_and_completed_ids_are_distinct_but_stable() {
        let start = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {"type": "tool-call", "name": "Read", "callId": "c9", "input": {}}}
        });
        let end = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {"type": "tool-call-result", "callId": "c9", "output": "done"}}
        });
        let a = decode_message("sess", "m-a", 1, &start);
        let b = decode_message("sess", "m-b", 2, &end);
        assert_eq!(a.events[0].event_type(), "tool.started");
        assert_eq!(b.events[0].event_type(), "tool.completed");
        assert_ne!(a.events[0].event_id, b.events[0].event_id);
        assert_eq!(a.events[0].correlation_id.as_deref(), Some("c9"));
        assert_eq!(b.events[0].correlation_id.as_deref(), Some("c9"));

        let a2 = decode_message("sess", "m-a", 1, &start);
        assert_eq!(a.events[0].event_id, a2.events[0].event_id);
    }

    #[test]
    fn codex_status_completed_emits_tool_completed() {
        let call = json!({
            "role": "agent",
            "content": {"type": "codex", "data": {
                "type": "tool-call", "name": "Write", "callId": "w1", "input": {"path": "/x"}, "status": "completed"
            }}
        });
        let decoded = decode_message("sess", "m-w", 10, &call);
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "tool.completed");
        match &decoded.events[0].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.kind, ToolKind::Write);
                assert_eq!(tool.status, ToolStatus::Completed);
            }
            other => panic!("unexpected payload: {other:?}"),
        }
    }

    #[test]
    fn output_system_api_error_projects_text_and_error_event() {
        let content = json!({
            "role": "agent",
            "content": {"type": "output", "data": {
                "type": "system", "subtype": "api_error", "error": "rate limited"
            }}
        });
        let decoded = decode_message("sess", "m-sys", 50, &content);
        assert_eq!(decoded.role_hint, RoleHint::System);
        assert_eq!(decoded.text.as_deref(), Some("rate limited"));
        assert_eq!(
            decoded.content,
            json!({"type": "text", "text": "rate limited"})
        );
        assert_eq!(decoded.events.len(), 1);
        assert_eq!(decoded.events[0].event_type(), "error.occurred");
        match &decoded.events[0].payload {
            BerryEventPayload::ErrorOccurred { error } => {
                assert_eq!(error.message, "rate limited");
                assert_eq!(error.kind, "provider_error");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
    }

    #[test]
    fn output_user_sidechain_is_hidden_raw_fallback() {
        let content = json!({
            "role": "agent",
            "content": {"type": "output", "data": {
                "type": "user", "isSidechain": true,
                "message": {"role": "user", "content": [{"type": "text", "text": "subagent prompt"}]}
            }}
        });
        let decoded = decode_message("sess", "m-side", 60, &content);
        assert!(decoded.text.is_none());
        assert!(decoded.raw_fallback);
        assert!(decoded.events.is_empty());
        assert_eq!(decoded.role_hint, RoleHint::User);
    }
}
