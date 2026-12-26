//! D-07: hub-side pure workflow parsing / normalization.
//!
//! Ported from the legacy web component helper `workflowParse.ts` (241 lines):
//! the DSH `workflow` tool call input (`{ meta: { name, description, phases },
//! script, run_in_background }`) and its result text (`workflow "NAME"
//! completed (N agents) ... Return value:` / `Error:` / `workflow "NAME"
//! started in the background as job workflow-<hex>`) are parsed into a
//! [`WorkflowPlan`] / [`WorkflowOutcome`] and normalized into protocol
//! [`WorkflowRecord`]s and `workflow.*` event payloads.
//!
//! These functions are pure and do not depend on any runner wire change:
//! `workflow_event_for_tool` derives the appropriate `workflow.*` payload from
//! a `ToolCallRecord` named `workflow`, and the normalized record can be
//! emitted by an adapter (or the runner in B6d) as `workflow.started` /
//! `workflow.backgrounded` / `workflow.completed` / `workflow.failed` /
//! `workflow.cancelled`. The hub's own projection of `workflow.*` events lives
//! in `berry-store::projection`.

use berry_protocol::{
    BerryEventPayload, ToolCallRecord, ToolStatus, WorkflowAgent, WorkflowPhase, WorkflowRecord,
};
use serde_json::Value;

/// One parsed phase of a workflow plan (title + optional detail + agent labels
/// declared inside the phase).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkflowPlanPhase {
    pub title: String,
    pub detail: Option<String>,
    pub agents: Vec<String>,
}

/// Parsed `workflow` tool input.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkflowPlan {
    pub name: Option<String>,
    pub description: Option<String>,
    /// True when the invocation asked for `run_in_background`.
    pub background: bool,
    pub phases: Vec<WorkflowPlanPhase>,
    /// Agent labels with no phase sibling (rendered outside the checklist).
    pub stray_agents: Vec<String>,
    /// True when the script carried a `[berry: truncated N chars]` marker.
    pub truncated: bool,
}

/// Parsed `workflow` tool result text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkflowOutcome {
    Completed {
        name: Option<String>,
        agents: u32,
        return_value: Option<String>,
    },
    Background {
        name: Option<String>,
        job_id: String,
    },
    Error {
        message: String,
    },
}

// ---------------------------------------------------------------------------
// Low-level ASCII scanners (no regex dependency)
// ---------------------------------------------------------------------------

fn match_ci(bytes: &[u8], idx: usize, needle: &str) -> bool {
    let needle = needle.as_bytes();
    if idx + needle.len() > bytes.len() {
        return false;
    }
    bytes[idx..idx + needle.len()]
        .iter()
        .zip(needle)
        .all(|(a, b)| a.to_ascii_lowercase() == *b)
}

fn find_ci(text: &str, needle: &str, from: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let lower_needle = needle.to_ascii_lowercase();
    if lower_needle.is_empty() || from >= bytes.len() {
        return None;
    }
    let first = lower_needle.as_bytes()[0];
    let mut idx = from;
    while idx + lower_needle.len() <= bytes.len() {
        if bytes[idx].to_ascii_lowercase() == first && match_ci(bytes, idx, &lower_needle) {
            return Some(idx);
        }
        idx += 1;
    }
    None
}

fn skip_ws(bytes: &[u8], mut idx: usize) -> usize {
    while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
        idx += 1;
    }
    idx
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// Parse a JS-style quoted string starting at `quote_idx` (which must point at
/// `'` or `"`), stopping at the matching unescaped quote and rejecting raw
/// newlines. Returns `(raw_contents, end_index_after_closing_quote)`.
fn scan_quoted(text: &str, quote_idx: usize, max_chars: Option<usize>) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let quote = *bytes.get(quote_idx)?;
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    let mut i = quote_idx + 1;
    let mut raw = Vec::new();
    let mut raw_chars = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' && i + 1 < bytes.len() {
            if bytes[i + 1] == b'\n' {
                return None;
            }
            raw.push(b);
            raw.push(bytes[i + 1]);
            raw_chars += 1;
            i += 2;
            continue;
        }
        if b == b'\n' {
            return None;
        }
        if b == quote {
            if let Some(max) = max_chars
                && (raw_chars == 0 || raw_chars > max)
            {
                return None;
            }
            let raw_str = String::from_utf8(raw).ok()?;
            return Some((raw_str, i + 1));
        }
        // Count UTF-8 continuation bytes as part of the same char.
        if b & 0xC0 != 0x80 {
            raw_chars += 1;
        }
        raw.push(b);
        i += 1;
    }
    None
}

/// Unescape JS string literal escapes `\\(['"`\\])` → the escaped char.
fn unescape_js_string_literal(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\'
            && let Some(&next) = chars.peek()
            && matches!(next, '\'' | '"' | '`' | '\\')
        {
            out.push(next);
            chars.next();
            continue;
        }
        out.push(ch);
    }
    out
}

// ---------------------------------------------------------------------------
// Truncation markers
// ---------------------------------------------------------------------------

fn parse_truncation_marker_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + "[berry:".len();
    i = skip_ws(bytes, i);
    if !match_ci(bytes, i, "truncated") {
        return None;
    }
    i += "truncated".len();
    let before_ws = i;
    i = skip_ws(bytes, i);
    if i == before_ws {
        return None;
    }
    let digits_start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits_start {
        return None;
    }
    let before_ws = i;
    i = skip_ws(bytes, i);
    if i == before_ws {
        return None;
    }
    if !match_ci(bytes, i, "char") {
        return None;
    }
    i += 4;
    if i < bytes.len() && (bytes[i] == b's' || bytes[i] == b'S') {
        i += 1;
    }
    i = skip_ws(bytes, i);
    if i < bytes.len() && bytes[i] == b']' {
        Some(i + 1)
    } else {
        None
    }
}

/// Strip `[berry: truncated N chars]` markers anywhere in the payload.
pub fn strip_workflow_truncation_markers(script: &str) -> (String, bool) {
    let bytes = script.as_bytes();
    let mut out = String::with_capacity(script.len());
    let mut truncated = false;
    let mut pos = 0usize;
    let mut last = 0usize;
    while pos < bytes.len() {
        if bytes[pos] == b'['
            && match_ci(bytes, pos, "[berry:")
            && let Some(end) = parse_truncation_marker_end(bytes, pos)
        {
            out.push_str(&script[last..pos]);
            last = end;
            truncated = true;
            pos = end;
            continue;
        }
        pos += 1;
    }
    out.push_str(&script[last..]);
    (out, truncated)
}

// ---------------------------------------------------------------------------
// Script scanning (phase() calls and label: opts)
// ---------------------------------------------------------------------------

/// Scan `phase('Title')` calls in source order, deduplicated by exact title.
fn scan_phase_calls(script: &str) -> Vec<String> {
    let bytes = script.as_bytes();
    let mut titles: Vec<String> = Vec::new();
    let mut pos = 0usize;
    while let Some(idx) = find_ci(script, "phase", pos) {
        pos = idx + "phase".len();
        if idx > 0 && is_word_byte(bytes[idx - 1]) {
            continue;
        }
        let mut i = skip_ws(bytes, idx + "phase".len());
        if bytes.get(i) != Some(&b'(') {
            continue;
        }
        i = skip_ws(bytes, i + 1);
        if let Some((raw, end)) = scan_quoted(script, i, None) {
            let title = unescape_js_string_literal(&raw).trim().to_string();
            if !title.is_empty() && !titles.contains(&title) {
                titles.push(title);
            }
            pos = end;
        }
    }
    titles
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ScriptAgent {
    label: String,
    phase_title: Option<String>,
}

/// Look for a `phase: 'Title'` sibling inside one opts literal.
fn find_phase_sibling(opts: &str) -> Option<String> {
    let bytes = opts.as_bytes();
    let mut pos = 0usize;
    while let Some(idx) = find_ci(opts, "phase", pos) {
        pos = idx + "phase".len();
        if idx > 0 && is_word_byte(bytes[idx - 1]) {
            continue;
        }
        let mut i = skip_ws(bytes, idx + "phase".len());
        if bytes.get(i) != Some(&b':') {
            continue;
        }
        i = skip_ws(bytes, i + 1);
        if let Some((raw, _end)) = scan_quoted(opts, i, None) {
            let title = unescape_js_string_literal(&raw).trim().to_string();
            if !title.is_empty() {
                return Some(title);
            }
        }
    }
    None
}

/// Scan `label: '...'` opts (1..=60 chars), pairing each with the nearest
/// `phase:` sibling inside its enclosing `{...}` literal.
fn scan_script_agents(script: &str) -> Vec<ScriptAgent> {
    let bytes = script.as_bytes();
    let mut agents = Vec::new();
    let mut pos = 0usize;
    while let Some(idx) = find_ci(script, "label", pos) {
        pos = idx + "label".len();
        if idx > 0 && is_word_byte(bytes[idx - 1]) {
            continue;
        }
        let mut i = skip_ws(bytes, idx + "label".len());
        if bytes.get(i) != Some(&b':') {
            continue;
        }
        i = skip_ws(bytes, i + 1);
        let Some((raw, end)) = scan_quoted(script, i, Some(60)) else {
            continue;
        };
        let label = unescape_js_string_literal(&raw).trim().to_string();
        if label.is_empty() {
            continue;
        }
        let mut phase_title = None;
        let open = script[..idx].rfind('{');
        if let Some(open) = open {
            let close = script[idx..].find('}').map(|rel| idx + rel);
            if let Some(close) = close
                && close > idx
            {
                // `close` excludes the '}' (same as JS slice(open, close)).
                phase_title = find_phase_sibling(&script[open..close]);
            }
        }
        agents.push(ScriptAgent { label, phase_title });
        pos = end;
    }
    agents
}

fn find_phase_index(phases: &[WorkflowPlanPhase], title: &str) -> Option<usize> {
    if let Some(idx) = phases.iter().position(|phase| phase.title == title) {
        return Some(idx);
    }
    let folded = title.to_lowercase();
    phases
        .iter()
        .position(|phase| phase.title.to_lowercase() == folded)
}

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

/// Parse the raw input of a `workflow` tool call into a [`WorkflowPlan`].
/// Returns `None` for non-workflow input.
pub fn parse_workflow_input(input: &Value) -> Option<WorkflowPlan> {
    let obj = input.as_object()?;
    let meta = obj.get("meta").and_then(Value::as_object);
    let raw_script = obj.get("script").and_then(Value::as_str);
    if meta.is_none() && raw_script.is_none() {
        return None;
    }

    let (script, truncated) = match raw_script {
        Some(raw) => strip_workflow_truncation_markers(raw),
        None => (String::new(), false),
    };

    let name = meta
        .and_then(|meta| meta.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let description = meta
        .and_then(|meta| meta.get("description"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);

    let mut phases: Vec<WorkflowPlanPhase> = Vec::new();
    if let Some(meta) = meta
        && let Some(entries) = meta.get("phases").and_then(Value::as_array)
    {
        for entry in entries {
            let Some(entry) = entry.as_object() else {
                continue;
            };
            let title = entry
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if title.is_empty() {
                continue;
            }
            let detail = entry
                .get("detail")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            phases.push(WorkflowPlanPhase {
                title: title.to_string(),
                detail,
                agents: Vec::new(),
            });
        }
    }

    let scanned_phases = scan_phase_calls(&script);
    if phases.is_empty() {
        for title in scanned_phases {
            phases.push(WorkflowPlanPhase {
                title,
                detail: None,
                agents: Vec::new(),
            });
        }
    }

    let scanned_agents = scan_script_agents(&script);
    let mut stray_agents = Vec::new();
    for agent in scanned_agents {
        let index = agent
            .phase_title
            .as_deref()
            .and_then(|title| find_phase_index(&phases, title));
        if let Some(idx) = index {
            if !phases[idx].agents.contains(&agent.label) {
                phases[idx].agents.push(agent.label.clone());
            }
        } else if let Some(phase_title) = agent.phase_title {
            // A label names a phase the structured meta did not declare; keep
            // the grouping instead of dropping it on the floor.
            phases.push(WorkflowPlanPhase {
                title: phase_title,
                detail: None,
                agents: vec![agent.label.clone()],
            });
        } else if !stray_agents.contains(&agent.label) {
            stray_agents.push(agent.label.clone());
        }
    }

    Some(WorkflowPlan {
        name,
        description,
        background: obj.get("run_in_background") == Some(&Value::Bool(true)),
        phases,
        stray_agents,
        truncated,
    })
}

// ---------------------------------------------------------------------------
// Result parsing
// ---------------------------------------------------------------------------

/// Only unwrap documented result/text containers; arbitrary objects are not
/// searched.
fn extract_workflow_result_text(result: &Value, depth: usize) -> Option<String> {
    if depth > 4 {
        return None;
    }
    match result {
        Value::String(text) => Some(text.clone()),
        Value::Array(items) => {
            let parts: Vec<&str> = items
                .iter()
                .filter_map(|block| {
                    block
                        .as_object()
                        .and_then(|obj| obj.get("text"))
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                })
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        Value::Object(map) => {
            for key in ["content", "text", "output", "error", "message"] {
                if let Some(Value::String(text)) = map.get(key) {
                    return Some(text.clone());
                }
            }
            for key in ["result", "output", "content"] {
                if let Some(child) = map.get(key)
                    && (child.is_object() || child.is_array())
                    && let Some(nested) = extract_workflow_result_text(child, depth + 1)
                {
                    return Some(nested);
                }
            }
            None
        }
        _ => None,
    }
}

fn parse_background_job(text: &str) -> Option<(Option<String>, String)> {
    let bytes = text.as_bytes();
    let mut pos = 0usize;
    while let Some(idx) = find_ci(text, "workflow", pos) {
        pos = idx + 1;
        let mut i = idx + "workflow".len();
        let ws_start = i;
        i = skip_ws(bytes, i);
        if i == ws_start || bytes.get(i) != Some(&b'"') {
            continue;
        }
        let name_start = i + 1;
        let quote_end = text[name_start..].find('"').map(|rel| name_start + rel);
        let Some(name_end) = quote_end else {
            continue;
        };
        let name_raw = &text[name_start..name_end];
        let mut j = name_end + 1;
        let ws_start = j;
        j = skip_ws(bytes, j);
        if j == ws_start || !match_ci(bytes, j, "started in the background as job") {
            continue;
        }
        j += "started in the background as job".len();
        let ws_start = j;
        j = skip_ws(bytes, j);
        if j == ws_start || !match_ci(bytes, j, "workflow-") {
            continue;
        }
        let job_start = j;
        j += "workflow-".len();
        let hex_start = j;
        while j < bytes.len() && bytes[j].is_ascii_hexdigit() {
            j += 1;
        }
        if j == hex_start {
            continue;
        }
        let name = if name_raw.is_empty() {
            None
        } else {
            Some(name_raw.to_string())
        };
        return Some((name, text[job_start..j].to_string()));
    }
    None
}

fn parse_completed(text: &str) -> Option<(Option<String>, u32)> {
    let bytes = text.as_bytes();
    let mut pos = 0usize;
    while let Some(idx) = find_ci(text, "workflow", pos) {
        pos = idx + 1;
        let mut i = idx + "workflow".len();
        let ws_start = i;
        i = skip_ws(bytes, i);
        if i == ws_start || bytes.get(i) != Some(&b'"') {
            continue;
        }
        let name_start = i + 1;
        let quote_end = text[name_start..].find('"').map(|rel| name_start + rel);
        let Some(name_end) = quote_end else {
            continue;
        };
        let name_raw = &text[name_start..name_end];
        let mut j = name_end + 1;
        let ws_start = j;
        j = skip_ws(bytes, j);
        if j == ws_start || !match_ci(bytes, j, "completed") {
            continue;
        }
        j += "completed".len();
        let ws_start = j;
        j = skip_ws(bytes, j);
        if j == ws_start || bytes.get(j) != Some(&b'(') {
            continue;
        }
        j += 1;
        let digits_start = j;
        let mut agents: u64 = 0;
        while j < bytes.len() && bytes[j].is_ascii_digit() {
            agents = agents
                .saturating_mul(10)
                .saturating_add(u64::from(bytes[j] - b'0'));
            j += 1;
        }
        if j == digits_start {
            continue;
        }
        let ws_start = j;
        j = skip_ws(bytes, j);
        if j == ws_start || !match_ci(bytes, j, "agent") {
            continue;
        }
        j += "agent".len();
        if j < bytes.len() && (bytes[j] == b's' || bytes[j] == b'S') {
            j += 1;
        }
        if bytes.get(j) != Some(&b')') {
            continue;
        }
        let name = if name_raw.is_empty() {
            None
        } else {
            Some(name_raw.to_string())
        };
        return Some((name, agents.min(u32::MAX as u64) as u32));
    }
    None
}

fn extract_return_value(text: &str) -> Option<String> {
    let idx = find_ci(text, "return value", 0)?;
    let bytes = text.as_bytes();
    let mut i = skip_ws(bytes, idx + "return value".len());
    if bytes.get(i) != Some(&b':') {
        return None;
    }
    i += 1;
    let mut rest = text[i..].trim();
    if rest.is_empty() {
        return None;
    }
    if rest.starts_with("```")
        && let Some(newline) = rest.find('\n')
    {
        rest = &rest[newline + 1..];
    }
    // Strip a closing fence `\n```\s*$`.
    let trimmed_end = rest.trim_end();
    if let Some(prefix) = trimmed_end.strip_suffix("```")
        && let Some(stripped) = prefix.strip_suffix('\n')
    {
        rest = stripped;
    }
    let (cleaned, _) = strip_workflow_truncation_markers(rest.trim());
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned.to_string())
    }
}

/// Parse the raw result of a `workflow` tool call.
pub fn parse_workflow_result(result: &Value) -> Option<WorkflowOutcome> {
    if result.is_null() {
        return None;
    }
    let text = extract_workflow_result_text(result, 0)?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("Error:") {
        let message = rest.trim();
        return Some(WorkflowOutcome::Error {
            message: if message.is_empty() {
                trimmed.to_string()
            } else {
                message.to_string()
            },
        });
    }
    if let Some((name, job_id)) = parse_background_job(trimmed) {
        return Some(WorkflowOutcome::Background { name, job_id });
    }
    if let Some((name, agents)) = parse_completed(trimmed) {
        return Some(WorkflowOutcome::Completed {
            name,
            agents,
            return_value: extract_return_value(trimmed),
        });
    }
    None
}

/// Map plan phases onto checklist statuses for the current tool state.
pub fn workflow_phase_status(
    index: usize,
    running: bool,
    outcome: Option<&WorkflowOutcome>,
) -> &'static str {
    if matches!(outcome, Some(WorkflowOutcome::Completed { .. })) {
        return "completed";
    }
    if running || matches!(outcome, Some(WorkflowOutcome::Background { .. })) {
        return if index == 0 { "in_progress" } else { "pending" };
    }
    "pending"
}

// ---------------------------------------------------------------------------
// Normalization into protocol records / events
// ---------------------------------------------------------------------------

/// Normalize a parsed plan/outcome into a protocol [`WorkflowRecord`].
///
/// `outcome = None` means the workflow is still running: phases follow
/// [`workflow_phase_status`] with `running = true`, the overall status is
/// `"backgrounded"` when the plan requested `run_in_background`, else
/// `"running"`.
pub fn normalize_workflow_record(
    workflow_id: &str,
    plan: Option<&WorkflowPlan>,
    outcome: Option<&WorkflowOutcome>,
) -> WorkflowRecord {
    let running = outcome.is_none();
    let status = match outcome {
        Some(WorkflowOutcome::Completed { .. }) => "completed".to_string(),
        Some(WorkflowOutcome::Background { .. }) => "backgrounded".to_string(),
        Some(WorkflowOutcome::Error { .. }) => "failed".to_string(),
        None => match plan {
            Some(plan) if plan.background => "backgrounded".to_string(),
            Some(_) => "running".to_string(),
            None => "unknown".to_string(),
        },
    };

    let outcome_name = match outcome {
        Some(WorkflowOutcome::Completed { name, .. })
        | Some(WorkflowOutcome::Background { name, .. }) => name.clone(),
        _ => None,
    };
    let name = outcome_name
        .filter(|value| !value.is_empty())
        .or_else(|| plan.and_then(|plan| plan.name.clone()));
    let description = plan.and_then(|plan| plan.description.clone());
    let background = match outcome {
        Some(WorkflowOutcome::Background { .. }) => Some(true),
        _ => plan.map(|plan| plan.background),
    };
    let job_id = match outcome {
        Some(WorkflowOutcome::Background { job_id, .. }) => Some(job_id.clone()),
        _ => None,
    };
    let return_value = match outcome {
        Some(WorkflowOutcome::Completed { return_value, .. }) => return_value.clone(),
        _ => None,
    };
    let error = match outcome {
        Some(WorkflowOutcome::Error { message }) => Some(message.clone()),
        _ => None,
    };

    let mut phases: Vec<WorkflowPhase> = Vec::new();
    let mut agents: Vec<WorkflowAgent> = Vec::new();
    let agent_state = match status.as_str() {
        "completed" => Some("completed".to_string()),
        "failed" => Some("failed".to_string()),
        "cancelled" => Some("cancelled".to_string()),
        _ => Some("running".to_string()),
    };
    if let Some(plan) = plan {
        for (phase_index, phase) in plan.phases.iter().enumerate() {
            phases.push(WorkflowPhase {
                index: phase_index as u32,
                title: phase.title.clone(),
                detail: phase.detail.clone(),
                status: Some(workflow_phase_status(phase_index, running, outcome).to_string()),
            });
            for label in &phase.agents {
                agents.push(WorkflowAgent {
                    index: agents.len() as u32,
                    label: label.clone(),
                    phase_index: Some(phase_index as u32),
                    state: agent_state.clone(),
                    ..Default::default()
                });
            }
        }
        for label in &plan.stray_agents {
            agents.push(WorkflowAgent {
                index: agents.len() as u32,
                label: label.clone(),
                phase_index: None,
                state: agent_state.clone(),
                ..Default::default()
            });
        }
    }

    WorkflowRecord {
        workflow_id: workflow_id.to_string(),
        name,
        description,
        status,
        background,
        job_id,
        phases,
        agents,
        return_value,
        error,
        ..Default::default()
    }
}

/// Parse a `workflow` tool input and normalize it to a started record.
pub fn normalize_workflow_started(workflow_id: &str, input: &Value) -> Option<WorkflowRecord> {
    let plan = parse_workflow_input(input)?;
    Some(normalize_workflow_record(workflow_id, Some(&plan), None))
}

/// Parse a `workflow` tool result and normalize it to a terminal record.
pub fn normalize_workflow_outcome(
    workflow_id: &str,
    plan: Option<&WorkflowPlan>,
    result: &Value,
) -> Option<WorkflowRecord> {
    let outcome = parse_workflow_result(result)?;
    Some(normalize_workflow_record(workflow_id, plan, Some(&outcome)))
}

/// Whether a tool call record names the DSH `workflow` tool.
pub fn is_workflow_tool(tool: &ToolCallRecord) -> bool {
    [
        tool.name.as_deref(),
        tool.native_name.as_deref(),
        tool.title.as_deref(),
    ]
    .into_iter()
    .flatten()
    .any(|name| {
        let lower = name.trim().to_ascii_lowercase();
        lower == "workflow" || lower.ends_with(".workflow") || lower.ends_with(":workflow")
    })
}

/// Parse a tool call record's `input` as a workflow plan when it names the
/// `workflow` tool.
pub fn workflow_plan_from_tool(tool: &ToolCallRecord) -> Option<WorkflowPlan> {
    if !is_workflow_tool(tool) {
        return None;
    }
    tool.input.as_ref().and_then(parse_workflow_input)
}

/// Derive the `workflow.*` event payload for a `workflow` tool record.
///
/// - running/pending tool with parseable input → `workflow.started` (or
///   `workflow.backgrounded` when `run_in_background` was requested);
/// - completed tool with a parseable result → `workflow.completed` /
///   `workflow.backgrounded` / `workflow.failed` (the latter for `Error:`);
/// - failed tool → `workflow.failed`;
/// - cancelled/interrupted tool → `workflow.cancelled`.
///
/// Returns `None` for non-workflow tools or unrecognizable results.
pub fn workflow_event_for_tool(tool: &ToolCallRecord) -> Option<BerryEventPayload> {
    if !is_workflow_tool(tool) {
        return None;
    }
    let workflow_id = tool.call_id.clone();
    let plan = tool.input.as_ref().and_then(parse_workflow_input);
    let result_value = tool.output.clone().or_else(|| {
        tool.error
            .as_ref()
            .map(|message| Value::String(message.clone()))
    });

    match tool.status {
        ToolStatus::Completed => {
            let outcome = result_value.as_ref().and_then(parse_workflow_result)?;
            let record = normalize_workflow_record(&workflow_id, plan.as_ref(), Some(&outcome));
            Some(match outcome {
                WorkflowOutcome::Completed { .. } => {
                    BerryEventPayload::WorkflowCompleted { workflow: record }
                }
                WorkflowOutcome::Background { .. } => {
                    BerryEventPayload::WorkflowBackgrounded { workflow: record }
                }
                WorkflowOutcome::Error { .. } => {
                    BerryEventPayload::WorkflowFailed { workflow: record }
                }
            })
        }
        ToolStatus::Failed => {
            let outcome = result_value
                .as_ref()
                .and_then(parse_workflow_result)
                .unwrap_or_else(|| WorkflowOutcome::Error {
                    message: tool
                        .error
                        .clone()
                        .unwrap_or_else(|| "workflow failed".to_string()),
                });
            let record = normalize_workflow_record(&workflow_id, plan.as_ref(), Some(&outcome));
            Some(BerryEventPayload::WorkflowFailed { workflow: record })
        }
        ToolStatus::Cancelled | ToolStatus::Interrupted => {
            let mut record = normalize_workflow_record(&workflow_id, plan.as_ref(), None);
            record.status = "cancelled".to_string();
            for phase in &mut record.phases {
                phase.status = Some("pending".to_string());
            }
            for agent in &mut record.agents {
                agent.state = Some("cancelled".to_string());
            }
            Some(BerryEventPayload::WorkflowCancelled { workflow: record })
        }
        _ => {
            let plan = plan?;
            let record = normalize_workflow_record(&workflow_id, Some(&plan), None);
            Some(if plan.background {
                BerryEventPayload::WorkflowBackgrounded { workflow: record }
            } else {
                BerryEventPayload::WorkflowStarted { workflow: record }
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strip_truncation_markers_anywhere() {
        let script = "phase('A')\nconst x = 1 [berry: truncated 4096 chars]";
        assert_eq!(
            strip_workflow_truncation_markers(script),
            ("phase('A')\nconst x = 1 ".to_string(), true)
        );
        let intact = "phase('A') // [note: not a marker]";
        assert_eq!(
            strip_workflow_truncation_markers(intact),
            (intact.to_string(), false)
        );
        // Case-insensitive and optional plural/whitespace.
        assert_eq!(
            strip_workflow_truncation_markers("x [BERRY: Truncated 12 char] y"),
            ("x  y".to_string(), true)
        );
    }

    #[test]
    fn parse_input_reads_structured_meta_phases() {
        let plan = parse_workflow_input(&json!({
            "meta": {
                "name": "repo-audit",
                "description": "Audit every file",
                "phases": [
                    {"title": "Scan", "detail": "find matching files"},
                    {"title": "Verify", "detail": null}
                ]
            },
            "script": "phase(\"unused\")"
        }))
        .unwrap();
        assert_eq!(plan.name.as_deref(), Some("repo-audit"));
        assert_eq!(plan.description.as_deref(), Some("Audit every file"));
        let titles: Vec<&str> = plan.phases.iter().map(|p| p.title.as_str()).collect();
        assert_eq!(titles, vec!["Scan", "Verify"]);
        assert_eq!(
            plan.phases[0].detail.as_deref(),
            Some("find matching files")
        );
        assert!(plan.phases[1].detail.is_none());
        assert_eq!(plan.phases.len(), 2);
    }

    #[test]
    fn parse_input_falls_back_to_script_phase_calls() {
        let plan = parse_workflow_input(&json!({
            "script": "phase('Discover')\nlog('working')\nphase('Fix')\nphase('Discover') // duplicate call"
        }))
        .unwrap();
        let titles: Vec<&str> = plan.phases.iter().map(|p| p.title.as_str()).collect();
        assert_eq!(titles, vec!["Discover", "Fix"]);
    }

    #[test]
    fn parse_input_empty_phases_and_background_truncation() {
        let plan = parse_workflow_input(&json!({"meta": {"name": "empty"}, "script": "return 1"}))
            .unwrap();
        assert!(plan.phases.is_empty());
        assert!(plan.stray_agents.is_empty());

        let plan = parse_workflow_input(&json!({
            "run_in_background": true,
            "script": "phase('A') [berry: truncated 9999 chars]"
        }))
        .unwrap();
        assert!(plan.background);
        assert!(plan.truncated);
        let titles: Vec<&str> = plan.phases.iter().map(|p| p.title.as_str()).collect();
        assert_eq!(titles, vec!["A"]);
    }

    #[test]
    fn parse_input_rejects_non_workflow_input() {
        assert!(parse_workflow_input(&Value::Null).is_none());
        assert!(parse_workflow_input(&json!("workflow")).is_none());
        assert!(parse_workflow_input(&json!({"command": "ls"})).is_none());
    }

    #[test]
    fn parse_input_groups_agent_labels_by_phase_sibling() {
        let script = [
            "phase('audit')",
            "const r1 = agent('look at a', { label: 'reader', phase: 'audit' })",
            "const r2 = agent('look at b', { phase: 'audit', label: 'checker' })",
            "const s = parallel([() => agent('x', { label: 'stray' })])",
            "pipeline(files, () => agent('y', { label: 'fixer', phase: 'repair' }))",
        ]
        .join("\n");
        let plan = parse_workflow_input(&json!({"script": script})).unwrap();
        let audit = plan.phases.iter().find(|p| p.title == "audit").unwrap();
        assert_eq!(audit.agents, vec!["reader", "checker"]);
        assert_eq!(plan.stray_agents, vec!["stray"]);
        let repair = plan.phases.iter().find(|p| p.title == "repair").unwrap();
        assert_eq!(repair.agents, vec!["fixer"]);
    }

    #[test]
    fn parse_input_label_length_and_unescape() {
        let long_label = "x".repeat(61);
        let plan = parse_workflow_input(&json!({
            "script": format!("agent('p', {{ label: '{long_label}' }})\nagent('q', {{ label: 'it\\'s fine' }})")
        }))
        .unwrap();
        assert_eq!(plan.stray_agents, vec!["it's fine"]);
    }

    #[test]
    fn parse_input_nearest_phase_sibling_for_adjacent_calls() {
        let plan = parse_workflow_input(&json!({
            "script": "agent('p1', { label: 'first', phase: 'one' }); agent('p2', { label: 'second', phase: 'two' })"
        }))
        .unwrap();
        let one = plan.phases.iter().find(|p| p.title == "one").unwrap();
        let two = plan.phases.iter().find(|p| p.title == "two").unwrap();
        assert_eq!(one.agents, vec!["first"]);
        assert_eq!(two.agents, vec!["second"]);
    }

    #[test]
    fn parse_result_completed_blocking_with_fence() {
        let result = [
            "workflow \"repo-audit\" completed (5 agents)",
            "",
            "Return value:",
            "```json",
            "{\"files\": 12, \"findings\": [\"a\", \"b\"]}",
            "```",
        ]
        .join("\n");
        assert_eq!(
            parse_workflow_result(&json!(result)),
            Some(WorkflowOutcome::Completed {
                name: Some("repo-audit".into()),
                agents: 5,
                return_value: Some("{\"files\": 12, \"findings\": [\"a\", \"b\"]}".into()),
            })
        );
    }

    #[test]
    fn parse_result_bare_json_and_truncated_return_value() {
        let result = "workflow \"x\" completed (1 agent)\nReturn value:\n{\"ok\":true}";
        assert_eq!(
            parse_workflow_result(&json!(result)),
            Some(WorkflowOutcome::Completed {
                name: Some("x".into()),
                agents: 1,
                return_value: Some("{\"ok\":true}".into()),
            })
        );
        let result = "workflow \"x\" completed (2 agents)\nReturn value:\n```json\n{\"half\": \" [berry: truncated 512 chars]";
        match parse_workflow_result(&json!(result)) {
            Some(WorkflowOutcome::Completed { return_value, .. }) => {
                let rv = return_value.unwrap();
                assert!(!rv.contains("berry: truncated"));
                assert!(rv.contains("\"half\""));
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    #[test]
    fn parse_result_error_and_background() {
        assert_eq!(
            parse_workflow_result(&json!("Error: Misused hooks end the whole script")),
            Some(WorkflowOutcome::Error {
                message: "Misused hooks end the whole script".into()
            })
        );
        assert_eq!(
            parse_workflow_result(&json!(
                "workflow \"repo-audit\" started in the background as job workflow-0f1e2d3c4b5a"
            )),
            Some(WorkflowOutcome::Background {
                name: Some("repo-audit".into()),
                job_id: "workflow-0f1e2d3c4b5a".into(),
            })
        );
    }

    #[test]
    fn parse_result_unwraps_containers_and_rejects_unknown() {
        assert_eq!(
            parse_workflow_result(&json!([{"type": "text", "text": "Error: boom"}])),
            Some(WorkflowOutcome::Error {
                message: "boom".into()
            })
        );
        assert_eq!(
            parse_workflow_result(&json!({"content": "workflow \"n\" completed (3 agents)"})),
            Some(WorkflowOutcome::Completed {
                name: Some("n".into()),
                agents: 3,
                return_value: None,
            })
        );
        assert!(parse_workflow_result(&Value::Null).is_none());
        assert!(parse_workflow_result(&json!("some unrelated tool output")).is_none());
    }

    #[test]
    fn phase_status_rules() {
        assert_eq!(workflow_phase_status(0, true, None), "in_progress");
        assert_eq!(workflow_phase_status(1, true, None), "pending");
        let completed = WorkflowOutcome::Completed {
            name: None,
            agents: 4,
            return_value: None,
        };
        assert_eq!(
            workflow_phase_status(0, false, Some(&completed)),
            "completed"
        );
        assert_eq!(
            workflow_phase_status(2, false, Some(&completed)),
            "completed"
        );
        let background = WorkflowOutcome::Background {
            name: None,
            job_id: "workflow-abc".into(),
        };
        assert_eq!(
            workflow_phase_status(0, false, Some(&background)),
            "in_progress"
        );
        assert_eq!(
            workflow_phase_status(1, false, Some(&background)),
            "pending"
        );
        let error = WorkflowOutcome::Error {
            message: "bad script".into(),
        };
        assert_eq!(workflow_phase_status(0, false, Some(&error)), "pending");
    }

    #[test]
    fn normalize_started_and_outcome_records() {
        let input = json!({
            "meta": {
                "name": "repo-audit",
                "description": "Audit every file",
                "phases": [{"title": "Scan"}, {"title": "Verify"}]
            },
            "script": "phase('audit')\nagent('x', { label: 'reader', phase: 'Scan' })"
        });
        let record = normalize_workflow_started("wf-1", &input).unwrap();
        assert_eq!(record.workflow_id, "wf-1");
        assert_eq!(record.name.as_deref(), Some("repo-audit"));
        assert_eq!(record.status, "running");
        assert_eq!(record.background, Some(false));
        assert_eq!(record.phases.len(), 2);
        assert_eq!(record.phases[0].status.as_deref(), Some("in_progress"));
        assert_eq!(record.phases[1].status.as_deref(), Some("pending"));
        assert!(record.agents.iter().any(|a| a.label == "reader"));

        let plan = parse_workflow_input(&input).unwrap();
        let result = "workflow \"repo-audit\" completed (2 agents)\nReturn value:\n{\"ok\":true}";
        let record = normalize_workflow_outcome("wf-1", Some(&plan), &json!(result)).unwrap();
        assert_eq!(record.status, "completed");
        assert_eq!(record.return_value.as_deref(), Some("{\"ok\":true}"));
        assert!(
            record
                .phases
                .iter()
                .all(|p| p.status.as_deref() == Some("completed"))
        );

        let bg_input = json!({"run_in_background": true, "script": "phase('A')"});
        let record = normalize_workflow_started("wf-bg", &bg_input).unwrap();
        assert_eq!(record.status, "backgrounded");
        assert_eq!(record.background, Some(true));
    }

    #[test]
    fn workflow_event_from_tool_record() {
        let mut tool = ToolCallRecord {
            call_id: "call-wf".into(),
            name: Some("workflow".into()),
            status: ToolStatus::InProgress,
            input: Some(json!({
                "meta": {"name": "repo-audit", "phases": [{"title": "Scan"}]},
                "script": "phase('Scan')"
            })),
            ..Default::default()
        };
        match workflow_event_for_tool(&tool) {
            Some(BerryEventPayload::WorkflowStarted { workflow }) => {
                assert_eq!(workflow.workflow_id, "call-wf");
                assert_eq!(workflow.name.as_deref(), Some("repo-audit"));
                assert_eq!(workflow.status, "running");
            }
            other => panic!("expected workflow.started, got {other:?}"),
        }

        tool.status = ToolStatus::Completed;
        tool.output = Some(json!(
            "workflow \"repo-audit\" completed (5 agents)\nReturn value:\n```json\n{\"files\": 12}\n```"
        ));
        match workflow_event_for_tool(&tool) {
            Some(BerryEventPayload::WorkflowCompleted { workflow }) => {
                assert_eq!(workflow.status, "completed");
                assert_eq!(workflow.return_value.as_deref(), Some("{\"files\": 12}"));
                assert_eq!(workflow.name.as_deref(), Some("repo-audit"));
            }
            other => panic!("expected workflow.completed, got {other:?}"),
        }

        // Background outcome maps to workflow.backgrounded.
        tool.output = Some(json!(
            "workflow \"repo-audit\" started in the background as job workflow-0f1e2d3c"
        ));
        match workflow_event_for_tool(&tool) {
            Some(BerryEventPayload::WorkflowBackgrounded { workflow }) => {
                assert_eq!(workflow.job_id.as_deref(), Some("workflow-0f1e2d3c"));
                assert_eq!(workflow.status, "backgrounded");
            }
            other => panic!("expected workflow.backgrounded, got {other:?}"),
        }

        // Failed tool maps to workflow.failed.
        tool.status = ToolStatus::Failed;
        tool.output = None;
        tool.error = Some("Error: Misused hooks".into());
        match workflow_event_for_tool(&tool) {
            Some(BerryEventPayload::WorkflowFailed { workflow }) => {
                assert_eq!(workflow.status, "failed");
                assert_eq!(workflow.error.as_deref(), Some("Misused hooks"));
            }
            other => panic!("expected workflow.failed, got {other:?}"),
        }

        // Non-workflow tools and unrecognized results return None.
        let mut other = tool.clone();
        other.name = Some("bash".into());
        assert!(workflow_event_for_tool(&other).is_none());
        tool.status = ToolStatus::Completed;
        tool.output = Some(json!("unrelated output"));
        tool.error = None;
        assert!(workflow_event_for_tool(&tool).is_none());
    }
}
