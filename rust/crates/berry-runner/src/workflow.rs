//! Workflow-axis event projection (D-07).
//!
//! The legacy `web/src/components/ToolCard/workflowParse.ts` parser is
//! rewritten here as pure functions over JSON values so adapter output can
//! raise unified `workflow.*` events:
//!
//! - `parse_workflow_input` reads the DSH `workflow` tool input
//!   (`{args, meta:{name,description,phases:[{title,detail}]},
//!   run_in_background, script}`) into phases + script-scanned agent labels
//!   (`phase('...')`, `label: '...'`, `phase: '...'` inside the label's opts
//!   object literal). `[berry: truncated N chars]` markers are stripped and
//!   reported through `truncated`; the script body itself never enters events
//!   (only `script_path` is carried).
//! - `parse_workflow_result` classifies the tool result text into
//!   `completed (N agents)` + return value, `started in the background as job
//!   workflow-<hex>`, or `Error: <message>`.
//! - [`WorkflowState`] tracks each workflow tool call (`workflow.started` →
//!   `workflow.updated` / `workflow.backgrounded` / `workflow.completed` /
//!   `workflow.failed` / `workflow.cancelled`).

use std::collections::HashMap;

use berry_protocol::{BerryEventPayload, WorkflowAgent, WorkflowPhase, WorkflowRecord};
use serde_json::Value;

use crate::adapter::AdapterEvent;

/// One phase as declared by `meta.phases` or scanned from `phase('...')`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorkflowPhaseDef {
    pub title: String,
    pub detail: Option<String>,
    pub agents: Vec<String>,
}

/// Parsed `workflow` tool input.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorkflowInput {
    pub name: Option<String>,
    pub description: Option<String>,
    pub background: bool,
    pub phases: Vec<WorkflowPhaseDef>,
    pub stray_agents: Vec<String>,
    pub truncated: bool,
}

/// Parsed `workflow` tool result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkflowResult {
    Completed {
        name: Option<String>,
        agents: u64,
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

/// True for the DSH `workflow` tool (also `functions.workflow`).
pub fn is_workflow_tool_name(name: &str) -> bool {
    let candidate = name.trim();
    let candidate = candidate.strip_prefix("functions.").unwrap_or(candidate);
    candidate.eq_ignore_ascii_case("workflow")
}

fn is_ident_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

fn starts_word(chars: &[char], i: usize, word: &str) -> Option<usize> {
    let word_chars: Vec<char> = word.chars().collect();
    if i + word_chars.len() > chars.len() {
        return None;
    }
    if i > 0 && is_ident_char(chars[i - 1]) {
        return None;
    }
    for (offset, expected) in word_chars.iter().enumerate() {
        if !chars[i + offset].eq_ignore_ascii_case(expected) {
            return None;
        }
    }
    let end = i + word_chars.len();
    if end < chars.len() && is_ident_char(chars[end]) {
        return None;
    }
    Some(end)
}

fn unescape_js_string_literal(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' && i + 1 < chars.len() {
            let next = chars[i + 1];
            if matches!(next, '\'' | '"' | '`' | '\\') {
                out.push(next);
                i += 2;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// Read a quoted JS string literal starting at `quote_index` (the opening
/// quote). Returns `(raw_contents, index_after_closing_quote)`; `None` when the
/// literal is unterminated, spans a newline, or is a backtick template literal
/// containing dynamic `${...}` interpolation (which cannot be statically
/// evaluated and would otherwise leak raw `${expr}` source into UI agent rows).
fn read_quoted(chars: &[char], quote_index: usize) -> Option<(String, usize)> {
    let quote = *chars.get(quote_index)?;
    if quote != '\'' && quote != '"' && quote != '`' {
        return None;
    }
    let mut raw = String::new();
    let mut i = quote_index + 1;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            raw.push(c);
            raw.push(chars[i + 1]);
            i += 2;
            continue;
        }
        if quote == '`' && c == '$' && i + 1 < chars.len() && chars[i + 1] == '{' {
            return None;
        }
        if c == quote {
            return Some((raw, i + 1));
        }
        if c == '\n' {
            return None;
        }
        raw.push(c);
        i += 1;
    }
    None
}

fn scan_phase_call_titles(script: &str) -> Vec<String> {
    let chars: Vec<char> = script.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if let Some(end) = starts_word(&chars, i, "phase") {
            let mut j = end;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && chars[j] == '(' {
                j += 1;
                while j < chars.len() && chars[j].is_whitespace() {
                    j += 1;
                }
                if let Some((raw, after)) = read_quoted(&chars, j) {
                    let title = unescape_js_string_literal(&raw).trim().to_string();
                    if !title.is_empty()
                        && !out.contains(&title)
                        && !berry_protocol::has_template_residue(&title)
                    {
                        out.push(title);
                    }
                    i = after;
                    continue;
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    out
}

#[derive(Debug, Clone)]
struct ScriptAgent {
    label: String,
    phase_title: Option<String>,
}

fn scan_phase_sibling(opts: &str) -> Option<String> {
    let chars: Vec<char> = opts.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if let Some(end) = starts_word(&chars, i, "phase") {
            let mut j = end;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && chars[j] == ':' {
                j += 1;
                while j < chars.len() && chars[j].is_whitespace() {
                    j += 1;
                }
                if let Some((raw, _)) = read_quoted(&chars, j) {
                    let title = unescape_js_string_literal(&raw).trim().to_string();
                    return if title.is_empty() || berry_protocol::has_template_residue(&title) {
                        None
                    } else {
                        Some(title)
                    };
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    None
}

fn scan_script_agents(script: &str) -> (Vec<String>, Vec<ScriptAgent>) {
    let phases = scan_phase_call_titles(script);
    let chars: Vec<char> = script.chars().collect();
    let mut agents = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if let Some(end) = starts_word(&chars, i, "label") {
            let mut j = end;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && chars[j] == ':' {
                j += 1;
                while j < chars.len() && chars[j].is_whitespace() {
                    j += 1;
                }
                if let Some((raw, after)) = read_quoted(&chars, j) {
                    let raw_len = raw.chars().count();
                    // Legacy LABEL_RE restricts the label body to 1..=60
                    // escaped characters; longer literals are not labels.
                    if (1..=60).contains(&raw_len) {
                        let label = unescape_js_string_literal(&raw).trim().to_string();
                        if !label.is_empty() && !berry_protocol::has_template_residue(&label) {
                            // Restrict the phase sibling search to the enclosing
                            // `{...}` opts literal so adjacent agent() calls do
                            // not bleed in.
                            let open = chars[..i].iter().rposition(|c| *c == '{');
                            let close = chars[i..].iter().position(|c| *c == '}').map(|p| p + i);
                            let phase_title = match (open, close) {
                                (Some(open), Some(close)) if close > i => {
                                    let opts: String = chars[open..close].iter().collect();
                                    scan_phase_sibling(&opts)
                                }
                                _ => None,
                            };
                            agents.push(ScriptAgent { label, phase_title });
                        }
                    }
                    i = after;
                    continue;
                }
            }
            i = end;
            continue;
        }
        i += 1;
    }
    (phases, agents)
}

/// Remove `[berry: truncated N chars]` markers injected when the runner clips
/// oversized payloads. Returns `(cleaned, truncated)`.
pub fn strip_workflow_truncation_markers(script: &str) -> (String, bool) {
    let bytes = script.as_bytes();
    let mut out = String::with_capacity(script.len());
    let mut cursor = 0;
    let mut truncated = false;
    let lower = script.to_ascii_lowercase();
    while cursor < script.len() {
        let Some(rel) = lower[cursor..].find("[berry:") else {
            out.push_str(&script[cursor..]);
            break;
        };
        let start = cursor + rel;
        let mut end = None;
        // Parse `[berry: truncated <digits> chars]` with optional whitespace.
        let rest = &lower[start + "[berry:".len()..];
        let mut idx = 0usize;
        let skip_ws = |s: &str, mut i: usize| {
            while i < s.len() && s.as_bytes()[i].is_ascii_whitespace() {
                i += 1;
            }
            i
        };
        idx = skip_ws(rest, idx);
        if rest[idx..].starts_with("truncated") {
            idx += "truncated".len();
            idx = skip_ws(rest, idx);
            let digits_start = idx;
            while idx < rest.len() && rest.as_bytes()[idx].is_ascii_digit() {
                idx += 1;
            }
            if idx > digits_start {
                idx = skip_ws(rest, idx);
                if rest[idx..].starts_with("char") {
                    idx += "char".len();
                    if rest[idx..].starts_with('s') {
                        idx += 1;
                    }
                    idx = skip_ws(rest, idx);
                    if rest[idx..].starts_with(']') {
                        idx += 1;
                        end = Some(start + "[berry:".len() + idx);
                    }
                }
            }
        }
        if let Some(end) = end {
            out.push_str(&script[cursor..start]);
            truncated = true;
            cursor = end;
        } else {
            // No valid marker here: copy up to and including "[berry:" and
            // continue scanning after it.
            out.push_str(&script[cursor..start + "[berry:".len()]);
            cursor = start + "[berry:".len();
        }
        let _ = bytes;
    }
    (out, truncated)
}

fn find_phase_index(phases: &[WorkflowPhaseDef], title: &str) -> Option<usize> {
    if let Some(index) = phases.iter().position(|phase| phase.title == title) {
        return Some(index);
    }
    let folded = title.to_lowercase();
    phases
        .iter()
        .position(|phase| phase.title.to_lowercase() == folded)
}

/// Parse a `workflow` tool input, mirroring legacy `parseWorkflowInput`.
pub fn parse_workflow_input(input: &Value) -> Option<WorkflowInput> {
    let object = input.as_object()?;
    let meta = object.get("meta").and_then(Value::as_object);
    let raw_script = object.get("script").and_then(Value::as_str);
    if meta.is_none() && raw_script.is_none() {
        return None;
    }
    let (script, truncated) = match raw_script {
        Some(raw) => strip_workflow_truncation_markers(raw),
        None => (String::new(), false),
    };
    let name = meta
        .and_then(|m| m.get("name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !berry_protocol::has_template_residue(s))
        .map(String::from);
    let description = meta
        .and_then(|m| m.get("description"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let mut phases: Vec<WorkflowPhaseDef> = Vec::new();
    if let Some(meta) = meta
        && let Some(entries) = meta.get("phases").and_then(Value::as_array)
    {
        for entry in entries {
            let Some(entry_obj) = entry.as_object() else {
                continue;
            };
            let Some(title) = entry_obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && !berry_protocol::has_template_residue(s))
            else {
                continue;
            };
            let detail = entry_obj
                .get("detail")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            phases.push(WorkflowPhaseDef {
                title: title.to_string(),
                detail,
                agents: Vec::new(),
            });
        }
    }

    let (scanned_phases, scanned_agents) = scan_script_agents(&script);
    if phases.is_empty() {
        for title in scanned_phases {
            phases.push(WorkflowPhaseDef {
                title,
                detail: None,
                agents: Vec::new(),
            });
        }
    }

    let mut stray_agents: Vec<String> = Vec::new();
    for agent in scanned_agents {
        match agent.phase_title.as_deref() {
            Some(title) => match find_phase_index(&phases, title) {
                Some(index) => {
                    if !phases[index].agents.contains(&agent.label) {
                        phases[index].agents.push(agent.label);
                    }
                }
                None => phases.push(WorkflowPhaseDef {
                    title: title.to_string(),
                    detail: None,
                    agents: vec![agent.label],
                }),
            },
            None => {
                if !stray_agents.contains(&agent.label) {
                    stray_agents.push(agent.label);
                }
            }
        }
    }

    let background = object
        .get("run_in_background")
        .or_else(|| object.get("runInBackground"))
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Some(WorkflowInput {
        name,
        description,
        background,
        phases,
        stray_agents,
        truncated,
    })
}

fn extract_workflow_result_text(result: &Value, depth: u8) -> Option<String> {
    if depth > 4 {
        return None;
    }
    match result {
        Value::String(text) => Some(text.clone()),
        Value::Array(entries) => {
            let parts: Vec<&str> = entries
                .iter()
                .filter_map(|block| {
                    block
                        .as_object()
                        .filter(|obj| obj.get("type").and_then(Value::as_str) == Some("text"))
                        .and_then(|obj| obj.get("text").and_then(Value::as_str))
                })
                .filter(|text| !text.is_empty())
                .collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("\n"))
            }
        }
        Value::Object(map) => {
            for key in ["content", "text", "output", "error", "message"] {
                if let Some(text) = map.get(key).and_then(Value::as_str) {
                    return Some(text.to_string());
                }
            }
            for key in ["result", "output", "content"] {
                if let Some(nested) = map.get(key)
                    && (nested.is_object() || nested.is_array())
                    && let Some(text) = extract_workflow_result_text(nested, depth + 1)
                {
                    return Some(text);
                }
            }
            None
        }
        _ => None,
    }
}

fn find_case_insensitive(haystack_lower: &str, needle: &str, from: usize) -> Option<usize> {
    if from > haystack_lower.len() {
        return None;
    }
    haystack_lower[from..].find(needle).map(|rel| from + rel)
}

/// Parse `workflow "<name>" started in the background as job workflow-<hex>`.
fn parse_background_result(trimmed: &str) -> Option<WorkflowResult> {
    let lower = trimmed.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(found) = find_case_insensitive(&lower, "workflow", pos) {
        let after_word = found + "workflow".len();
        let rest = &trimmed[after_word..];
        let rest_trimmed = rest.trim_start();
        if let Some(stripped) = rest_trimmed.strip_prefix('"') {
            let Some(close) = stripped.find('"') else {
                pos = after_word;
                continue;
            };
            let name = &stripped[..close];
            let after_name = &stripped[close + 1..];
            let after_name_lower = after_name.to_ascii_lowercase();
            let marker = "started in the background as job";
            if let Some(marker_pos) = after_name_lower.find(marker) {
                let mut idx = marker_pos + marker.len();
                let bytes = after_name.as_bytes();
                while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                    idx += 1;
                }
                let job_tail = &after_name[idx..];
                let job_lower = job_tail.to_ascii_lowercase();
                if job_lower.starts_with("workflow-") {
                    let hex: String = job_tail["workflow-".len()..]
                        .chars()
                        .take_while(|c| c.is_ascii_hexdigit())
                        .collect();
                    if !hex.is_empty() {
                        return Some(WorkflowResult::Background {
                            name: if name.is_empty() {
                                None
                            } else {
                                Some(name.to_string())
                            },
                            job_id: format!("workflow-{hex}"),
                        });
                    }
                }
            }
        }
        pos = after_word;
    }
    None
}

fn extract_return_value(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let marker = "return value";
    let found = lower.find(marker)?;
    let after_marker = &text[found + marker.len()..];
    let trimmed_after = after_marker.trim_start();
    let after_colon = trimmed_after.strip_prefix(':')?;
    let mut rest = after_colon.trim().to_string();
    if rest.is_empty() {
        return None;
    }
    if rest.starts_with("```")
        && let Some(nl) = rest.find('\n')
    {
        rest = rest[nl + 1..].to_string();
    }
    let trimmed_end = rest.trim_end();
    if let Some(stripped) = trimmed_end.strip_suffix("```") {
        rest = stripped.trim_end_matches('\n').to_string();
    }
    let (cleaned, _) = strip_workflow_truncation_markers(rest.trim());
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// Parse `workflow "<name>" completed (<n> agents)`.
fn parse_completed_result(trimmed: &str) -> Option<WorkflowResult> {
    let lower = trimmed.to_ascii_lowercase();
    let mut pos = 0;
    while let Some(found) = find_case_insensitive(&lower, "workflow", pos) {
        let after_word = found + "workflow".len();
        let rest = &trimmed[after_word..];
        let rest_trimmed = rest.trim_start();
        if let Some(stripped) = rest_trimmed.strip_prefix('"') {
            let Some(close) = stripped.find('"') else {
                pos = after_word;
                continue;
            };
            let name = &stripped[..close];
            let after_name = stripped[close + 1..].trim_start();
            let after_name_lower = after_name.to_ascii_lowercase();
            if after_name_lower.starts_with("completed") {
                let tail = after_name["completed".len()..].trim_start();
                if let Some(after_open) = tail.strip_prefix('(') {
                    let inside = after_open.trim_start();
                    let digits: String =
                        inside.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if !digits.is_empty() {
                        let rest_inside = inside[digits.len()..].trim_start();
                        let rest_lower = rest_inside.to_ascii_lowercase();
                        let agent_word = if rest_lower.starts_with("agents)") {
                            Some("agents)")
                        } else if rest_lower.starts_with("agent)") {
                            Some("agent)")
                        } else {
                            None
                        };
                        if agent_word.is_some() {
                            return Some(WorkflowResult::Completed {
                                name: if name.is_empty() {
                                    None
                                } else {
                                    Some(name.to_string())
                                },
                                agents: digits.parse().unwrap_or(0),
                                return_value: extract_return_value(trimmed),
                            });
                        }
                    }
                }
            }
        }
        pos = after_word;
    }
    None
}

/// Parse Claude Code 2.1.358's background result ("Workflow launched in
/// background. Task ID: <task> ... Run ID: <run>"). The Task ID is the
/// background task's id (the same id its `background_tasks_changed` snapshot
/// and `task_notification` carry).
fn parse_claude_background_result(trimmed: &str) -> Option<WorkflowResult> {
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("workflow launched in background") {
        return None;
    }
    let marker = "task id:";
    let idx = lower.find(marker)?;
    let rest = trimmed[idx + marker.len()..].trim_start();
    let task_id: String = rest.chars().take_while(|c| !c.is_whitespace()).collect();
    if task_id.is_empty() {
        return None;
    }
    Some(WorkflowResult::Background {
        name: None,
        job_id: task_id,
    })
}

/// Parse a `workflow` tool result, mirroring legacy `parseWorkflowResult`.
pub fn parse_workflow_result(result: &Value) -> Option<WorkflowResult> {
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
        return Some(WorkflowResult::Error {
            message: if message.is_empty() {
                trimmed.to_string()
            } else {
                message.to_string()
            },
        });
    }
    if let Some(outcome) = parse_claude_background_result(trimmed) {
        return Some(outcome);
    }
    if let Some(outcome) = parse_background_result(trimmed) {
        return Some(outcome);
    }
    if let Some(outcome) = parse_completed_result(trimmed) {
        return Some(outcome);
    }
    None
}

/// Phase status mapping (legacy `workflowPhaseStatus`).
pub fn workflow_phase_status(
    index: usize,
    running: bool,
    completed: bool,
    background: bool,
) -> &'static str {
    if completed {
        return "completed";
    }
    if running || background {
        return if index == 0 { "in_progress" } else { "pending" };
    }
    "pending"
}

fn build_phases(
    input: &WorkflowInput,
    running: bool,
    completed: bool,
    background: bool,
) -> Vec<WorkflowPhase> {
    input
        .phases
        .iter()
        .enumerate()
        .map(|(index, phase)| WorkflowPhase {
            index: index as u32,
            title: phase.title.clone(),
            detail: phase.detail.clone(),
            status: Some(workflow_phase_status(index, running, completed, background).to_string()),
        })
        .collect()
}

fn build_agents(input: &WorkflowInput, running: bool, completed: bool) -> Vec<WorkflowAgent> {
    let mut agents = Vec::new();
    let mut push_agent = |label: &str, phase_index: Option<u32>, state: &str| {
        let index = agents.len() as u32;
        agents.push(WorkflowAgent {
            index,
            label: label.to_string(),
            phase_index,
            state: Some(state.to_string()),
            ..Default::default()
        });
    };
    for (phase_index, phase) in input.phases.iter().enumerate() {
        let state = if completed {
            "completed"
        } else if running && phase_index == 0 {
            "running"
        } else {
            "queued"
        };
        for agent in &phase.agents {
            push_agent(agent, Some(phase_index as u32), state);
        }
    }
    for agent in &input.stray_agents {
        let state = if completed {
            "completed"
        } else if running {
            "running"
        } else {
            "queued"
        };
        push_agent(agent, None, state);
    }
    agents
}

/// Per-turn workflow projection tracker.
#[derive(Debug, Default)]
pub struct WorkflowState {
    /// In-flight workflow records keyed by tool call id.
    pub active: HashMap<String, WorkflowRecord>,
    /// Parsed input keyed by tool call id (kept for finalization).
    inputs: HashMap<String, WorkflowInput>,
    /// Last event payload fingerprint per call (folds repeated identical updates).
    last_emitted: HashMap<String, Value>,
}

impl WorkflowState {
    pub fn new() -> Self {
        Self::default()
    }

    fn emit(
        &mut self,
        call_id: &str,
        payload: BerryEventPayload,
        force: bool,
    ) -> Vec<AdapterEvent> {
        if !force {
            if let Ok(value) = serde_json::to_value(&payload) {
                if self.last_emitted.get(call_id) == Some(&value) {
                    return vec![];
                }
                self.last_emitted.insert(call_id.to_string(), value);
            }
        } else if let Ok(value) = serde_json::to_value(&payload) {
            self.last_emitted.insert(call_id.to_string(), value);
        }
        vec![AdapterEvent::new(payload).with_item(call_id)]
    }

    /// Record a `workflow` tool start and emit `workflow.started`
    /// (+ `workflow.backgrounded` when `run_in_background` was requested).
    pub fn on_tool_start(
        &mut self,
        call_id: &str,
        tool_name: &str,
        input: Option<&Value>,
        turn_id: &str,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        if !is_workflow_tool_name(tool_name) {
            return vec![];
        }
        let parsed = input.and_then(parse_workflow_input).unwrap_or_default();
        let workflow_id = format!("wf-{call_id}");
        let phases = build_phases(&parsed, true, false, parsed.background);
        let agents = build_agents(&parsed, true, false);
        let script_path = input
            .and_then(|v| v.get("script_path").or_else(|| v.get("scriptPath")))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(String::from);
        let mut record = WorkflowRecord {
            workflow_id: workflow_id.clone(),
            session_id: None,
            turn_id: Some(turn_id.to_string()),
            name: parsed.name.clone(),
            description: parsed.description.clone(),
            status: "running".to_string(),
            background: Some(parsed.background),
            job_id: None,
            phases,
            agents,
            return_value: None,
            error: None,
            script_path,
            started_at: Some(now_ms),
            updated_at: Some(now_ms),
            ..Default::default()
        };
        let mut out = self.emit(
            call_id,
            BerryEventPayload::WorkflowStarted {
                workflow: record.clone(),
            },
            true,
        );
        if parsed.background {
            record.status = "backgrounded".to_string();
            record.updated_at = Some(now_ms);
            out.extend(self.emit(
                call_id,
                BerryEventPayload::WorkflowBackgrounded {
                    workflow: record.clone(),
                },
                true,
            ));
        }
        self.active.insert(call_id.to_string(), record);
        self.inputs.insert(call_id.to_string(), parsed);
        out
    }

    fn settle(&mut self, call_id: &str, mut record: WorkflowRecord, now_ms: i64) -> WorkflowRecord {
        record.updated_at = Some(now_ms);
        self.active.insert(call_id.to_string(), record.clone());
        record
    }

    /// Record a `workflow` tool failure directly (e.g. tool_result is_error).
    pub fn on_tool_failed(
        &mut self,
        call_id: &str,
        tool_name: &str,
        error: &str,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        if !is_workflow_tool_name(tool_name) {
            return vec![];
        }
        let Some(mut record) = self.active.get(call_id).cloned() else {
            return vec![];
        };
        record.status = "failed".to_string();
        record.error = Some(if error.trim().is_empty() {
            "workflow failed".to_string()
        } else {
            error.to_string()
        });
        for phase in &mut record.phases {
            if phase.status.as_deref() != Some("completed") {
                phase.status = Some("failed".to_string());
            }
        }
        for agent in &mut record.agents {
            if matches!(agent.state.as_deref(), Some("running") | Some("queued")) {
                agent.state = Some("failed".to_string());
            }
        }
        let record = self.settle(call_id, record, now_ms);
        let out = self.emit(
            call_id,
            BerryEventPayload::WorkflowFailed {
                workflow: record.clone(),
            },
            true,
        );
        self.inputs.remove(call_id);
        out
    }

    /// Record a `workflow` tool result and emit the matching terminal/update
    /// event.
    pub fn on_tool_result(
        &mut self,
        call_id: &str,
        tool_name: &str,
        output: &Value,
        is_error: bool,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        if !is_workflow_tool_name(tool_name) {
            return vec![];
        }
        let Some(mut record) = self.active.get(call_id).cloned() else {
            return vec![];
        };
        let parsed_result = parse_workflow_result(output);
        if is_error {
            let message = match &parsed_result {
                Some(WorkflowResult::Error { message }) => message.clone(),
                _ => {
                    let text = extract_workflow_result_text(output, 0)
                        .map(|t| t.trim().to_string())
                        .filter(|t| !t.is_empty())
                        .unwrap_or_else(|| "workflow failed".to_string());
                    text.strip_prefix("Error:")
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(text)
                }
            };
            return self.on_tool_failed(call_id, tool_name, &message, now_ms);
        }
        match parsed_result {
            Some(WorkflowResult::Error { message }) => {
                self.on_tool_failed(call_id, tool_name, &message, now_ms)
            }
            Some(WorkflowResult::Background { name, job_id }) => {
                if record.name.is_none() {
                    record.name = name;
                }
                record.status = "backgrounded".to_string();
                record.background = Some(true);
                record.job_id = Some(job_id);
                let record = self.settle(call_id, record, now_ms);
                // Backgrounded records remain active until a terminal event or
                // turn flush; emit even when only the job id changed.
                let out = self.emit(
                    call_id,
                    BerryEventPayload::WorkflowBackgrounded { workflow: record },
                    true,
                );
                self.inputs.remove(call_id);
                out
            }
            Some(WorkflowResult::Completed {
                name,
                agents,
                return_value,
            }) => {
                if record.name.is_none() {
                    record.name = name;
                }
                record.status = "completed".to_string();
                record.return_value = return_value;
                if let Some(input) = self.inputs.get(call_id) {
                    record.phases = build_phases(input, false, true, false);
                    record.agents = build_agents(input, false, true);
                } else {
                    for phase in &mut record.phases {
                        phase.status = Some("completed".to_string());
                    }
                    let _ = agents;
                }
                for agent in &mut record.agents {
                    agent.state = Some("completed".to_string());
                }
                let record = self.settle(call_id, record, now_ms);
                let out = self.emit(
                    call_id,
                    BerryEventPayload::WorkflowCompleted { workflow: record },
                    true,
                );
                self.inputs.remove(call_id);
                out
            }
            None => {
                // The tool succeeded but the result text is not one of the
                // documented workflow outcomes: settle the record as completed
                // without inventing a return value.
                record.status = "completed".to_string();
                if let Some(input) = self.inputs.get(call_id) {
                    record.phases = build_phases(input, false, true, false);
                    record.agents = build_agents(input, false, true);
                }
                for phase in &mut record.phases {
                    phase.status = Some("completed".to_string());
                }
                for agent in &mut record.agents {
                    agent.state = Some("completed".to_string());
                }
                let record = self.settle(call_id, record, now_ms);
                let out = self.emit(
                    call_id,
                    BerryEventPayload::WorkflowCompleted { workflow: record },
                    true,
                );
                self.inputs.remove(call_id);
                out
            }
        }
    }

    /// Emit `workflow.updated` for an in-progress tool update.
    pub fn on_tool_progress(
        &mut self,
        call_id: &str,
        tool_name: &str,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        if !is_workflow_tool_name(tool_name) {
            return vec![];
        }
        let Some(mut record) = self.active.get(call_id).cloned() else {
            return vec![];
        };
        if matches!(
            record.status.as_str(),
            "completed" | "failed" | "cancelled" | "backgrounded"
        ) {
            return vec![];
        }
        record.updated_at = Some(now_ms);
        self.active.insert(call_id.to_string(), record.clone());
        self.emit(
            call_id,
            BerryEventPayload::WorkflowUpdated { workflow: record },
            true,
        )
    }

    /// Record a tool cancellation for an active workflow.
    pub fn on_tool_cancelled(
        &mut self,
        call_id: &str,
        tool_name: &str,
        reason: Option<&str>,
    ) -> Vec<AdapterEvent> {
        if !is_workflow_tool_name(tool_name) {
            return vec![];
        }
        let Some(mut record) = self.active.get(call_id).cloned() else {
            return vec![];
        };
        record.status = "cancelled".to_string();
        record.error = reason.map(String::from);
        for phase in &mut record.phases {
            if phase.status.as_deref() != Some("completed") {
                phase.status = Some("cancelled".to_string());
            }
        }
        for agent in &mut record.agents {
            if matches!(agent.state.as_deref(), Some("running") | Some("queued")) {
                agent.state = Some("cancelled".to_string());
            }
        }
        let out = self.emit(
            call_id,
            BerryEventPayload::WorkflowCancelled { workflow: record },
            true,
        );
        self.inputs.remove(call_id);
        out
    }

    /// A background task carrying this workflow (`job_id` = the task id)
    /// reported its end: emit the matching terminal workflow event.
    pub fn on_background_task_finished(
        &mut self,
        job_id: &str,
        status: &str,
        error: Option<&str>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let Some((call_id, mut record)) = self
            .active
            .iter()
            .find(|(_, record)| record.job_id.as_deref() == Some(job_id))
            .map(|(call_id, record)| (call_id.clone(), record.clone()))
        else {
            return vec![];
        };
        if matches!(record.status.as_str(), "completed" | "failed" | "cancelled") {
            return vec![];
        }
        let (agent_state, phase_state) = match status {
            "completed" => ("completed", "completed"),
            "failed" => ("failed", "failed"),
            "cancelled" => ("cancelled", "cancelled"),
            _ => return vec![],
        };
        record.status = status.to_string();
        record.updated_at = Some(now_ms);
        if status == "failed" {
            record.error = Some(
                error
                    .filter(|e| !e.trim().is_empty())
                    .unwrap_or("workflow failed")
                    .to_string(),
            );
        } else if status == "cancelled" {
            record.error = error.map(str::to_string);
        }
        for phase in &mut record.phases {
            if phase.status.as_deref() != Some("completed") {
                phase.status = Some(phase_state.to_string());
            }
        }
        for agent in &mut record.agents {
            if !matches!(agent.state.as_deref(), Some("completed")) {
                agent.state = Some(agent_state.to_string());
            }
        }
        let payload = match status {
            "completed" => BerryEventPayload::WorkflowCompleted {
                workflow: record.clone(),
            },
            "failed" => BerryEventPayload::WorkflowFailed {
                workflow: record.clone(),
            },
            _ => BerryEventPayload::WorkflowCancelled {
                workflow: record.clone(),
            },
        };
        self.settle(&call_id, record, now_ms);
        self.inputs.remove(&call_id);
        self.emit(&call_id, payload, true)
    }

    /// Turn ended: settle any in-flight workflow as failed, and a backgrounded
    /// one as cancelled — the turn's process ends with the turn, so a workflow
    /// it still lists as backgrounded can never report back.
    pub fn flush(&mut self, now_ms: i64) -> Vec<AdapterEvent> {
        let open: Vec<String> = self
            .active
            .iter()
            .filter(|(_, record)| {
                !matches!(record.status.as_str(), "completed" | "failed" | "cancelled")
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut out = Vec::new();
        for call_id in open {
            if let Some(mut record) = self.active.remove(&call_id) {
                let backgrounded = record.status == "backgrounded";
                record.status = if backgrounded {
                    "cancelled".to_string()
                } else {
                    "failed".to_string()
                };
                record.error = Some(if backgrounded {
                    "turn ended before the background workflow finished".to_string()
                } else {
                    "turn ended before workflow settled".to_string()
                });
                record.updated_at = Some(now_ms);
                for phase in &mut record.phases {
                    if phase.status.as_deref() != Some("completed") {
                        phase.status = Some(record.status.clone());
                    }
                }
                for agent in &mut record.agents {
                    if matches!(agent.state.as_deref(), Some("running") | Some("queued")) {
                        agent.state = Some(record.status.clone());
                    }
                }
                let payload = if backgrounded {
                    BerryEventPayload::WorkflowCancelled { workflow: record }
                } else {
                    BerryEventPayload::WorkflowFailed { workflow: record }
                };
                out.extend(self.emit(&call_id, payload, true));
            }
        }
        self.inputs.clear();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn truncation_markers_are_stripped_and_reported() {
        let script = "phase('A')\nconst x = 1 [berry: truncated 4096 chars]";
        let (cleaned, truncated) = strip_workflow_truncation_markers(script);
        assert_eq!(cleaned, "phase('A')\nconst x = 1 ");
        assert!(truncated);
        let untouched = "phase('A') // [note: not a marker]";
        let (cleaned, truncated) = strip_workflow_truncation_markers(untouched);
        assert_eq!(cleaned, untouched);
        assert!(!truncated);
    }

    #[test]
    fn a_background_task_ending_settles_its_workflow() {
        let mut state = WorkflowState::new();
        let input = json!({
            "meta": {"name": "audit"},
            "script": "phase('Deep-Read')\nagent('x', { label: 'reader' })"
        });
        let _ = state.on_tool_start("call-bg", "workflow", Some(&input), "turn-1", 100);
        let bg = state.on_tool_result(
            "call-bg",
            "workflow",
            &json!("Workflow launched in background. Task ID: wd123\nSummary: Audit\nRun ID: wf_1\nYou will be notified when it completes."),
            false,
            200,
        );
        assert!(matches!(
            &bg[0].payload,
            BerryEventPayload::WorkflowBackgrounded { workflow }
                if workflow.job_id.as_deref() == Some("wd123") && workflow.status == "backgrounded"
        ));
        // An unrelated task ending leaves the workflow alone.
        assert!(
            state
                .on_background_task_finished("wd-other", "completed", None, 250)
                .is_empty()
        );
        let done = state.on_background_task_finished("wd123", "completed", None, 300);
        assert_eq!(done.len(), 1);
        match &done[0].payload {
            BerryEventPayload::WorkflowCompleted { workflow } => {
                assert_eq!(workflow.status, "completed");
                assert_eq!(workflow.job_id.as_deref(), Some("wd123"));
                assert!(
                    workflow
                        .phases
                        .iter()
                        .all(|p| p.status.as_deref() == Some("completed"))
                );
            }
            other => panic!("expected workflow.completed, got {other:?}"),
        }
        // A second terminal notification is a no-op.
        assert!(
            state
                .on_background_task_finished("wd123", "failed", None, 400)
                .is_empty()
        );
    }

    #[test]
    fn phases_prefer_structured_meta_and_fall_back_to_script() {
        let structured = json!({
            "meta": {
                "name": "repo-audit",
                "description": "Audit every file",
                "phases": [
                    {"title": "Scan", "detail": "find matching files"},
                    {"title": "Verify", "detail": null}
                ]
            },
            "script": "phase(\"unused\")"
        });
        let parsed = parse_workflow_input(&structured).expect("workflow input");
        assert_eq!(parsed.name.as_deref(), Some("repo-audit"));
        assert_eq!(parsed.description.as_deref(), Some("Audit every file"));
        assert_eq!(parsed.phases.len(), 2);
        assert_eq!(parsed.phases[0].title, "Scan");
        assert_eq!(
            parsed.phases[0].detail.as_deref(),
            Some("find matching files")
        );
        assert_eq!(parsed.phases[1].detail, None);

        let script_only = json!({
            "script": "phase('Discover')\nlog('working')\nphase('Fix')\nphase('Discover') // dup"
        });
        let parsed = parse_workflow_input(&script_only).unwrap();
        let titles: Vec<&str> = parsed.phases.iter().map(|p| p.title.as_str()).collect();
        assert_eq!(titles, vec!["Discover", "Fix"]);
        assert!(parse_workflow_input(&json!({"command": "ls"})).is_none());
        assert!(parse_workflow_input(&json!("workflow")).is_none());
    }

    #[test]
    fn script_agent_labels_group_by_phase_and_strays_are_kept() {
        let script = [
            "phase('audit')",
            "const r1 = agent('look at a', { label: 'reader', phase: 'audit' })",
            "const r2 = agent('look at b', { phase: 'audit', label: 'checker' })",
            "const s = parallel([() => agent('x', { label: 'stray' })])",
            "pipeline(files, () => agent('y', { label: 'fixer', phase: 'repair' }))",
        ]
        .join("\n");
        let parsed = parse_workflow_input(&json!({"script": script})).unwrap();
        let audit = parsed.phases.iter().find(|p| p.title == "audit").unwrap();
        assert_eq!(audit.agents, vec!["reader", "checker"]);
        let repair = parsed.phases.iter().find(|p| p.title == "repair").unwrap();
        assert_eq!(repair.agents, vec!["fixer"]);
        assert_eq!(parsed.stray_agents, vec!["stray"]);

        let long_label = "x".repeat(61);
        let parsed = parse_workflow_input(&json!({
            "script": format!("agent('p', {{ label: '{long_label}' }})\nagent('q', {{ label: 'it\\'s fine' }})")
        }))
        .unwrap();
        assert_eq!(parsed.stray_agents, vec!["it's fine"]);

        let parsed = parse_workflow_input(&json!({
            "run_in_background": true,
            "script": "phase('A') [berry: truncated 9999 chars]"
        }))
        .unwrap();
        assert!(parsed.background);
        assert!(parsed.truncated);
        assert_eq!(parsed.phases.len(), 1);
        assert_eq!(parsed.phases[0].title, "A");
    }

    #[test]
    fn ignores_dynamic_template_literal_labels_and_phases() {
        let input = json!({
            "meta": { "name": "audit", "phases": [{ "title": "Phase 1" }] },
            "script": "phase(`Dynamic ${idx}`)\nagent('p', { label: `audit:${slice.id}`, phase: 'Phase 1' })\nagent('q', { label: `static-worker`, phase: 'Phase 1' })"
        });
        let parsed = parse_workflow_input(&input).expect("valid workflow input");
        assert_eq!(parsed.phases.len(), 1);
        assert_eq!(parsed.phases[0].title, "Phase 1");
        assert_eq!(parsed.phases[0].agents, vec!["static-worker"]);
        assert!(parsed.stray_agents.is_empty());
    }

    #[test]
    fn results_classify_completed_background_and_error() {
        let completed = [
            "workflow \"repo-audit\" completed (5 agents)",
            "",
            "Return value:",
            "```json",
            "{\"files\": 12, \"findings\": [\"a\", \"b\"]}",
            "```",
        ]
        .join("\n");
        assert_eq!(
            parse_workflow_result(&json!(completed)),
            Some(WorkflowResult::Completed {
                name: Some("repo-audit".into()),
                agents: 5,
                return_value: Some("{\"files\": 12, \"findings\": [\"a\", \"b\"]}".into()),
            })
        );
        let bare = "workflow \"x\" completed (1 agent)\nReturn value:\n{\"ok\":true}";
        assert_eq!(
            parse_workflow_result(&json!(bare)),
            Some(WorkflowResult::Completed {
                name: Some("x".into()),
                agents: 1,
                return_value: Some("{\"ok\":true}".into()),
            })
        );
        let truncated = "workflow \"x\" completed (2 agents)\nReturn value:\n```json\n{\"half\": \" [berry: truncated 512 chars]";
        match parse_workflow_result(&json!(truncated)).unwrap() {
            WorkflowResult::Completed { return_value, .. } => {
                let rv = return_value.unwrap();
                assert!(!rv.contains("berry: truncated"));
                assert!(rv.contains("\"half\""));
            }
            other => panic!("expected completed, got {other:?}"),
        }
        assert_eq!(
            parse_workflow_result(&json!("Error: Misused hooks end the whole script")),
            Some(WorkflowResult::Error {
                message: "Misused hooks end the whole script".into()
            })
        );
        assert_eq!(
            parse_workflow_result(&json!(
                "workflow \"repo-audit\" started in the background as job workflow-0f1e2d3c4b5a"
            )),
            Some(WorkflowResult::Background {
                name: Some("repo-audit".into()),
                job_id: "workflow-0f1e2d3c4b5a".into()
            })
        );
        // Claude Code 2.1.358's background result: a launched workflow is
        // backgrounded, not completed, and its task id is its job id.
        let claude_bg = "Workflow launched in background. Task ID: wd0370bvx\n\
Summary: Deep research audit\n\
Transcript dir: /tmp/workflows/wf_0170\n\
Run ID: wf_0170\n\n\
You will be notified when it completes. Use /workflows to watch live progress.";
        assert_eq!(
            parse_workflow_result(&json!(claude_bg)),
            Some(WorkflowResult::Background {
                name: None,
                job_id: "wd0370bvx".into()
            })
        );
        assert_eq!(
            parse_workflow_result(&json!([{"type": "text", "text": "Error: boom"}])),
            Some(WorkflowResult::Error {
                message: "boom".into()
            })
        );
        assert_eq!(
            parse_workflow_result(&json!({"content": "workflow \"n\" completed (3 agents)"})),
            Some(WorkflowResult::Completed {
                name: Some("n".into()),
                agents: 3,
                return_value: None
            })
        );
        assert!(parse_workflow_result(&Value::Null).is_none());
        assert!(parse_workflow_result(&json!("some unrelated tool output")).is_none());
    }

    #[test]
    fn tracker_projects_started_completed_and_backgrounded() {
        let mut state = WorkflowState::new();
        let input = json!({
            "meta": {"name": "repo-audit", "description": "Audit", "phases": [{"title": "Scan"}, {"title": "Fix"}]},
            "script": "phase('Scan')\nagent('p', { label: 'reader', phase: 'Scan' })"
        });
        let started = state.on_tool_start("call-1", "workflow", Some(&input), "turn-1", 100);
        assert_eq!(started.len(), 1);
        match &started[0].payload {
            BerryEventPayload::WorkflowStarted { workflow } => {
                assert_eq!(workflow.workflow_id, "wf-call-1");
                assert_eq!(workflow.status, "running");
                assert_eq!(workflow.name.as_deref(), Some("repo-audit"));
                assert_eq!(workflow.phases.len(), 2);
                assert_eq!(workflow.phases[0].status.as_deref(), Some("in_progress"));
                assert_eq!(workflow.phases[1].status.as_deref(), Some("pending"));
                assert_eq!(workflow.agents.len(), 1);
                assert_eq!(workflow.agents[0].label, "reader");
                assert_eq!(workflow.agents[0].state.as_deref(), Some("running"));
                assert_eq!(workflow.started_at, Some(100));
            }
            other => panic!("expected workflow.started, got {other:?}"),
        }
        let completed = state.on_tool_result(
            "call-1",
            "workflow",
            &json!("workflow \"repo-audit\" completed (2 agents)\nReturn value:\n{\"ok\":true}"),
            false,
            200,
        );
        assert_eq!(completed.len(), 1);
        match &completed[0].payload {
            BerryEventPayload::WorkflowCompleted { workflow } => {
                assert_eq!(workflow.status, "completed");
                assert_eq!(workflow.return_value.as_deref(), Some("{\"ok\":true}"));
                assert!(
                    workflow
                        .phases
                        .iter()
                        .all(|p| p.status.as_deref() == Some("completed"))
                );
            }
            other => panic!("expected workflow.completed, got {other:?}"),
        }

        let bg_input = json!({
            "meta": {"name": "bg-run"},
            "run_in_background": true,
            "script": "phase('Go')"
        });
        let started = state.on_tool_start("call-2", "workflow", Some(&bg_input), "turn-1", 300);
        assert_eq!(started.len(), 2);
        assert!(matches!(
            started[0].payload,
            BerryEventPayload::WorkflowStarted { .. }
        ));
        assert!(matches!(
            started[1].payload,
            BerryEventPayload::WorkflowBackgrounded { .. }
        ));
        let backgrounded = state.on_tool_result(
            "call-2",
            "workflow",
            &json!("workflow \"bg-run\" started in the background as job workflow-0f1e2d3c"),
            false,
            400,
        );
        assert_eq!(backgrounded.len(), 1);
        match &backgrounded[0].payload {
            BerryEventPayload::WorkflowBackgrounded { workflow } => {
                assert_eq!(workflow.job_id.as_deref(), Some("workflow-0f1e2d3c"));
                assert_eq!(workflow.status, "backgrounded");
            }
            other => panic!("expected workflow.backgrounded, got {other:?}"),
        }

        let failed_input = json!({"meta": {"name": "bad"}, "script": "phase('X')"});
        let _ = state.on_tool_start("call-3", "workflow", Some(&failed_input), "turn-1", 500);
        let failed = state.on_tool_result(
            "call-3",
            "workflow",
            &json!("Error: Misused hooks"),
            false,
            600,
        );
        assert!(matches!(
            &failed[0].payload,
            BerryEventPayload::WorkflowFailed { workflow } if workflow.error.as_deref() == Some("Misused hooks")
        ));
        let cancelled_input = json!({"meta": {"name": "stop"}, "script": "phase('X')"});
        let _ = state.on_tool_start("call-4", "workflow", Some(&cancelled_input), "turn-1", 700);
        let cancelled = state.on_tool_cancelled("call-4", "workflow", Some("user"));
        assert!(matches!(
            &cancelled[0].payload,
            BerryEventPayload::WorkflowCancelled { workflow } if workflow.status == "cancelled"
        ));
    }
}
