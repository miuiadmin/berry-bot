//! Background-task axis projection (D-08).
//!
//! Unifies Claude `system/background_tasks_changed` snapshots,
//! `task_started` / `task_progress` / `task_notification` SDK frames,
//! `run_in_background` tool calls, Codex/ACP adapter handoff of tools still
//! open when a turn settles, and end-of-process `background.lost`.
//!
//! `awaited` and `needs_user_action` stay two independent booleans:
//! `awaited` means the agent says it will wait for the task (the thread stays
//! Working); `needs_user_action` means the task is waiting for a person. They
//! are always populated explicitly (never `None`) on records this module
//! builds.

use std::collections::HashMap;

use berry_protocol::{
    BackgroundTaskRecord, BerryEventPayload, ToolCallRecord, ToolKind, ToolStatus,
};
use serde_json::{Value, json};

use crate::adapter::AdapterEvent;

fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn get_str(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| str_at(value, key).map(String::from))
}

fn get_i64(value: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(found) = value.get(*key)
            && !found.is_null()
        {
            if let Some(number) = found.as_i64() {
                return Some(number);
            }
            if let Some(number) = found.as_f64()
                && number.is_finite()
            {
                return Some(number as i64);
            }
        }
    }
    None
}

fn get_bool(value: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_bool))
}

/// Map a provider task type onto the unified `BackgroundTaskRecord.kind`
/// vocabulary (`command | monitor | background_task | subagent | workflow |
/// heartbeat | unknown`).
pub fn normalize_background_kind(raw: &str) -> &'static str {
    let folded: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    match folded.as_str() {
        "localbash" | "bash" | "shell" | "backgroundshell" | "runcommand" | "command" | "cmd"
        | "cron" | "sessioncron" => "command",
        "monitor" => "monitor",
        "mcptask" | "backgroundtask" | "task" | "schedulewakeup" => "background_task",
        "localagent" | "localsubagent" | "teammate" | "subagent" | "agent" => "subagent",
        "localworkflow" | "workflow" => "workflow",
        "heartbeat" => "heartbeat",
        _ => "unknown",
    }
}

/// Parse Claude's `system/background_tasks_changed` snapshot. Accepts the
/// raw SDK system frame as well as the legacy role-wrapped
/// `{role:"agent", content:{type:"output", data:{...}}}` envelope used by
/// agy/CLI forwarding. Returns `None` for any other frame or a malformed
/// `tasks` value.
pub fn parse_claude_background_tasks(value: &Value) -> Option<Vec<BackgroundTaskRecord>> {
    fn find_data(value: &Value) -> Option<&Value> {
        if value.get("subtype").and_then(Value::as_str) == Some("background_tasks_changed") {
            return Some(value);
        }
        if value.get("type").and_then(Value::as_str) == Some("background_tasks_changed") {
            return Some(value);
        }
        if let Some(content) = value.get("content")
            && let Some(data) = content.get("data")
            && let Some(found) = find_data(data)
        {
            return Some(found);
        }
        if let Some(data) = value.get("data")
            && let Some(found) = find_data(data)
        {
            return Some(found);
        }
        if let Some(message) = value.get("message")
            && let Some(found) = find_data(message)
        {
            return Some(found);
        }
        None
    }
    let data = find_data(value)?;
    let tasks = data.get("tasks")?.as_array()?;
    let mut out = Vec::new();
    for task in tasks {
        if !task.is_object() {
            continue;
        }
        let task_id = get_str(task, &["task_id", "taskId", "id"]).unwrap_or_default();
        let raw_kind = get_str(task, &["task_type", "taskType", "type"]).unwrap_or_default();
        let description = get_str(task, &["description", "label", "title"]);
        let label = get_str(task, &["label"]).or_else(|| description.clone());
        let status = get_str(task, &["status", "state"])
            .map(|s| s.to_ascii_lowercase().replace([' ', '-'], "_"))
            .filter(|s| {
                matches!(
                    s.as_str(),
                    "running"
                        | "monitoring"
                        | "waiting"
                        | "blocked"
                        | "completed"
                        | "failed"
                        | "cancelled"
                        | "lost"
                )
            })
            .unwrap_or_else(|| "running".to_string());
        out.push(BackgroundTaskRecord {
            task_id,
            session_id: None,
            turn_id: None,
            kind: normalize_background_kind(&raw_kind).to_string(),
            label,
            description,
            command: get_str(task, &["command", "cmd"]),
            cwd: get_str(task, &["cwd", "workdir", "working_directory"]),
            status,
            run_id: get_str(task, &["run_id", "runId"]),
            native_kind: Some(raw_kind.clone()).filter(|k| !k.is_empty()),
            awaited: Some(get_bool(task, &["awaited", "awaited_by_agent"]).unwrap_or(false)),
            needs_user_action: Some(
                get_bool(task, &["needsUserAction", "needs_user_action"]).unwrap_or(false),
            ),
            parent_task_id: get_str(task, &["parent_task_id", "parentTaskId"]),
            native_item_id: get_str(task, &["native_item_id", "nativeItemId"]),
            tool_call_id: get_str(task, &["tool_call_id", "toolCallId"]),
            exit_code: get_i64(task, &["exit_code", "exitCode"]),
            output_path: get_str(task, &["output_path", "outputPath", "output_file"]),
            stoppable: Some(true),
            started_at: get_i64(task, &["started_at", "startedAt"]),
            settled_at: None,
            provenance: Some("provider_snapshot".to_string()),
            confidence: Some("strong".to_string()),
            ..Default::default()
        });
    }
    Some(out)
}

fn record_from_event(
    event: &Value,
    kind_default: &str,
    provenance: &str,
    confidence: &str,
) -> BackgroundTaskRecord {
    let task_id = get_str(event, &["task_id", "taskId", "id"]).unwrap_or_default();
    let raw_kind = get_str(event, &["task_type", "taskType", "type"])
        .unwrap_or_else(|| kind_default.to_string());
    let kind = normalize_background_kind(&raw_kind).to_string();
    let description = get_str(event, &["description", "summary", "label", "title"]);
    let awaited = get_bool(event, &["awaited", "awaited_by_agent"])
        .unwrap_or(matches!(kind.as_str(), "subagent" | "workflow"));
    BackgroundTaskRecord {
        task_id,
        session_id: None,
        turn_id: None,
        kind,
        label: get_str(event, &["label"]).or_else(|| description.clone()),
        description,
        command: get_str(event, &["command", "cmd"]),
        cwd: get_str(event, &["cwd", "workdir", "working_directory"]),
        status: get_str(event, &["status", "state"])
            .map(|s| s.to_ascii_lowercase().replace([' ', '-'], "_"))
            .filter(|s| {
                matches!(
                    s.as_str(),
                    "running"
                        | "monitoring"
                        | "waiting"
                        | "blocked"
                        | "completed"
                        | "failed"
                        | "cancelled"
                        | "lost"
                )
            })
            .unwrap_or_else(|| "running".to_string()),
        run_id: get_str(event, &["run_id", "runId"]),
        native_kind: Some(raw_kind.clone()).filter(|k| !k.is_empty()),
        awaited: Some(awaited),
        needs_user_action: Some(
            get_bool(event, &["needsUserAction", "needs_user_action"]).unwrap_or(false),
        ),
        parent_task_id: get_str(event, &["parent_task_id", "parentTaskId"]),
        native_item_id: get_str(event, &["native_item_id", "nativeItemId", "tool_use_id"]),
        tool_call_id: get_str(event, &["tool_call_id", "toolCallId", "tool_use_id"]),
        exit_code: get_i64(event, &["exit_code", "exitCode"]),
        output_path: get_str(event, &["output_path", "outputPath", "output_file"]),
        stoppable: Some(true),
        started_at: get_i64(event, &["started_at", "startedAt"]).or(None),
        settled_at: None,
        provenance: Some(provenance.to_string()),
        confidence: Some(confidence.to_string()),
        ..Default::default()
    }
}

/// Build the record for a `run_in_background` tool call (Claude Bash / Task /
/// PowerShell, ACP command tools).
#[allow(clippy::too_many_arguments)]
pub fn record_for_background_tool(
    task_id: &str,
    tool: &ToolCallRecord,
    kind: &str,
    command: Option<String>,
    description: Option<String>,
    tool_call_id: &str,
    tool_name: &str,
    now_ms: i64,
) -> BackgroundTaskRecord {
    let label = description
        .clone()
        .or_else(|| command.clone())
        .or_else(|| tool.title.clone())
        .or_else(|| tool.name.clone())
        .or_else(|| Some(tool_name.to_string()));
    let cwd = tool
        .input
        .as_ref()
        .and_then(|input| get_str(input, &["cwd", "workdir", "path"]));
    BackgroundTaskRecord {
        task_id: task_id.to_string(),
        session_id: None,
        turn_id: None,
        kind: kind.to_string(),
        label,
        description,
        command,
        cwd,
        status: "running".to_string(),
        awaited: Some(false),
        needs_user_action: Some(false),
        parent_task_id: None,
        native_item_id: Some(tool.call_id.clone()),
        tool_call_id: Some(tool_call_id.to_string()),
        exit_code: None,
        output_path: None,
        stoppable: Some(true),
        started_at: Some(now_ms),
        settled_at: None,
        provenance: Some("tool_result".to_string()),
        confidence: Some("strong".to_string()),
        ..Default::default()
    }
}

/// Extract a Claude background task id from a Bash tool result text such as
/// `"Command running in background with ID: bash_123"` or
/// `"moved to the background (ID: bash_123)"`.
pub fn extract_background_task_id(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let background_pos = lower.find("background")?;
    let after = &text[background_pos..];
    let upper = after.to_ascii_uppercase();
    let id_pos = upper.find("ID:")?;
    let rest = after[id_pos + 3..].trim_start();
    let id: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
        .collect();
    let id = id.trim_end_matches('.').to_string();
    if id.is_empty() { None } else { Some(id) }
}

fn infer_kind_from_tool(tool: &ToolCallRecord, semantic_name: &str) -> &'static str {
    let lower = semantic_name.to_ascii_lowercase();
    if tool.kind == ToolKind::Subagent
        || lower.contains("subagent")
        || lower == "task"
        || lower == "agent"
        || lower.starts_with("task:")
        || lower.starts_with("agent:")
    {
        return "subagent";
    }
    if lower.contains("monitor") {
        return "monitor";
    }
    if lower.contains("workflow") {
        return "workflow";
    }
    if tool.kind == ToolKind::Execute
        || lower.contains("bash")
        || lower.contains("shell")
        || lower.contains("command")
        || lower.contains("exec")
    {
        return "command";
    }
    if lower.contains("task") || lower.contains("job") {
        return "background_task";
    }
    if lower.contains("agent") {
        return "subagent";
    }
    "unknown"
}

/// Projection state carried by an adapter turn.
#[derive(Debug, Default)]
pub struct BackgroundState {
    pub tasks: HashMap<String, BackgroundTaskRecord>,
    last_snapshot: Option<Value>,
    /// Background task ids already handed off as started (avoids duplicates).
    handed_off: Vec<String>,
}

impl BackgroundState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Emit `background.snapshot` (full replacement) unless identical to the
    /// previous snapshot.
    pub fn snapshot(&mut self, tasks: Vec<BackgroundTaskRecord>) -> Vec<AdapterEvent> {
        let value = serde_json::to_value(&tasks).ok();
        if value.is_some() && value == self.last_snapshot {
            return vec![];
        }
        self.last_snapshot = value;
        self.tasks.clear();
        for task in &tasks {
            self.tasks.insert(task.task_id.clone(), task.clone());
        }
        vec![AdapterEvent::new(BerryEventPayload::BackgroundSnapshot {
            tasks,
        })]
    }

    /// Start a task. Skips when an identical record was already emitted.
    pub fn started(&mut self, task: BackgroundTaskRecord) -> Vec<AdapterEvent> {
        if let Some(existing) = self.tasks.get(&task.task_id) {
            let same = serde_json::to_value(existing).ok() == serde_json::to_value(&task).ok();
            if same && existing.status == task.status {
                return vec![];
            }
        }
        let task_id = task.task_id.clone();
        self.tasks.insert(task_id.clone(), task.clone());
        vec![AdapterEvent::new(BerryEventPayload::BackgroundStarted { task }).with_item(task_id)]
    }

    /// A job named by a bridge (dsh: `bash-…`, `wf-…`) takes over the
    /// placeholder its backgrounded tool call opened under the call id. One
    /// run is one task: the placeholder is retired with `background.lost`
    /// before the job is announced — a projection keys its list by task id,
    /// so a placeholder left behind stays `running` for good and the
    /// session's list row keeps its spinner (2026-12-29).
    pub fn job_started(&mut self, mut task: BackgroundTaskRecord) -> Vec<AdapterEvent> {
        let mut out = Vec::new();
        if let Some(call_id) = task.tool_call_id.clone()
            && call_id != task.task_id
            && let Some(prior) = self.tasks.remove(&call_id)
        {
            out.push(
                AdapterEvent::new(BerryEventPayload::BackgroundLost {
                    task_id: call_id.clone(),
                    reason: Some("promoted".to_string()),
                })
                .with_item(call_id),
            );
            if task.started_at.is_none() {
                task.started_at = prior.started_at;
            }
            if task.command.is_none() {
                task.command = prior.command;
            }
            if task.label.is_none() {
                task.label = prior.label;
            }
        }
        out.extend(self.started(task));
        out
    }

    /// Emit `background.updated` (merging with the tracked record).
    pub fn updated(&mut self, task: BackgroundTaskRecord) -> Vec<AdapterEvent> {
        let mut merged = self.tasks.get(&task.task_id).cloned().unwrap_or_default();
        merged.task_id = task.task_id.clone();
        merge_task(&mut merged, &task);
        self.tasks.insert(merged.task_id.clone(), merged.clone());
        let item_id = merged.task_id.clone();
        vec![
            AdapterEvent::new(BerryEventPayload::BackgroundUpdated { task: merged })
                .with_item(item_id),
        ]
    }

    /// Mark a task finished with an explicit outcome status.
    pub fn finished(
        &mut self,
        task_id: &str,
        status: &str,
        exit_code: Option<i64>,
        error: Option<&str>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let mut task = self
            .tasks
            .remove(task_id)
            .unwrap_or_else(|| BackgroundTaskRecord {
                task_id: task_id.to_string(),
                kind: "unknown".to_string(),
                awaited: Some(false),
                needs_user_action: Some(false),
                ..Default::default()
            });
        task.status = status.to_string();
        if exit_code.is_some() {
            task.exit_code = exit_code;
            if status == "completed" && exit_code.is_some_and(|code| code != 0) {
                task.status = "failed".to_string();
            }
        }
        if let Some(error) = error
            && !error.trim().is_empty()
        {
            task.description = Some(error.to_string());
        }
        task.settled_at = Some(now_ms);
        self.tasks.insert(task.task_id.clone(), task.clone());
        vec![
            AdapterEvent::new(BerryEventPayload::BackgroundFinished { task })
                .with_item(task_id.to_string()),
        ]
    }

    /// Emit `background.attention` (waiting for the user).
    pub fn attention(
        &mut self,
        task_id: &str,
        status: &str,
        description: Option<&str>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let mut task = self
            .tasks
            .get(task_id)
            .cloned()
            .unwrap_or_else(|| BackgroundTaskRecord {
                task_id: task_id.to_string(),
                kind: "unknown".to_string(),
                awaited: Some(false),
                settled_at: None,
                ..Default::default()
            });
        task.status = status.to_string();
        task.needs_user_action = Some(true);
        if let Some(description) = description
            && !description.trim().is_empty()
        {
            task.description = Some(description.to_string());
        }
        if task.started_at.is_none() {
            task.started_at = Some(now_ms);
        }
        self.tasks.insert(task.task_id.clone(), task.clone());
        vec![
            AdapterEvent::new(BerryEventPayload::BackgroundAttention { task })
                .with_item(task_id.to_string()),
        ]
    }

    /// Handle a Claude `task_started` / `task_progress` / `task_notification`
    /// SDK frame. Returns `[]` when the frame carries no task id.
    pub fn handle_claude_task_frame(
        &mut self,
        kind: &str,
        event: &Value,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let task_id = match get_str(event, &["task_id", "taskId", "id"]) {
            Some(id) => id,
            None => return vec![],
        };
        match kind {
            "task_started" => {
                let mut task =
                    record_from_event(event, "background_task", "provider_event", "strong");
                task.task_id = task_id;
                task.started_at = task.started_at.or(Some(now_ms));
                if self.tasks.contains_key(&task.task_id) {
                    self.updated(task)
                } else {
                    self.started(task)
                }
            }
            "task_progress" | "task_updated" => {
                if !self.tasks.contains_key(&task_id) {
                    let mut task =
                        record_from_event(event, "background_task", "provider_event", "strong");
                    task.task_id = task_id;
                    return self.started(task);
                }
                let mut task = self.tasks.get(&task_id).cloned().unwrap_or_default();
                task.task_id = task_id.clone();
                let patch = event.get("patch").filter(|v| v.is_object());
                let source = patch.unwrap_or(event);
                if let Some(desc) = get_str(source, &["description", "summary", "label", "title"]) {
                    task.description = Some(desc);
                }
                if let Some(status) = get_str(source, &["status", "state"])
                    .map(|s| s.to_ascii_lowercase().replace([' ', '-'], "_"))
                    .filter(|s| {
                        matches!(
                            s.as_str(),
                            "running"
                                | "monitoring"
                                | "waiting"
                                | "blocked"
                                | "completed"
                                | "failed"
                                | "cancelled"
                                | "lost"
                        )
                    })
                {
                    task.status = status;
                }
                if let Some(progress_text) = get_str(event, &["summary", "message"]) {
                    task.progress = Some(json!({ "message": progress_text }));
                } else if let Some(last_tool) = get_str(event, &["last_tool_name", "lastToolName"])
                {
                    task.progress = Some(json!({ "lastToolName": last_tool }));
                }
                if let Some(usage) = event.get("usage").filter(|v| v.is_object()) {
                    task.progress = Some(json!({ "usage": usage }));
                }
                if let Some(output) = get_str(source, &["output_file", "outputFile", "output_path"])
                {
                    task.output_path = Some(output);
                }
                if let Some(exit) = get_i64(source, &["exit_code", "exitCode"]) {
                    task.exit_code = Some(exit);
                }
                task.last_output_at = Some(now_ms);
                self.updated(task)
            }
            "task_notification" => {
                let raw_status = get_str(event, &["status", "state", "outcome"])
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let status_now = raw_status.replace([' ', '-'], "_");
                if matches!(
                    status_now.as_str(),
                    "needs_user_action"
                        | "needsuseraction"
                        | "needs_input"
                        | "needsinput"
                        | "waiting"
                        | "blocked"
                ) {
                    let status = if status_now.starts_with("blocked") {
                        "blocked"
                    } else {
                        "waiting"
                    };
                    return self.attention(
                        &task_id,
                        status,
                        get_str(event, &["description", "summary", "message"]).as_deref(),
                        now_ms,
                    );
                }
                let exit_code = get_i64(event, &["exit_code", "exitCode"]);
                let status = match status_now.as_str() {
                    "completed" | "complete" | "done" | "success" | "succeeded" => "completed",
                    "failed" | "error" => "failed",
                    "cancelled" | "canceled" | "stopped" | "stopping" => "cancelled",
                    "running" | "in_progress" | "started" => {
                        return if self.tasks.contains_key(&task_id) {
                            let mut task = self.tasks.get(&task_id).cloned().unwrap_or_default();
                            task.task_id = task_id;
                            task.status = "running".to_string();
                            self.updated(task)
                        } else {
                            let mut task = record_from_event(
                                event,
                                "background_task",
                                "provider_event",
                                "strong",
                            );
                            task.task_id = task_id;
                            self.started(task)
                        };
                    }
                    _ => "completed",
                };
                let error = get_str(event, &["error", "errorMessage", "error_message"]);
                self.finished(&task_id, status, exit_code, error.as_deref(), now_ms)
            }
            _ => vec![],
        }
    }

    /// Project a `run_in_background` tool call start.
    pub fn on_background_tool_start(
        &mut self,
        call_id: &str,
        tool_name: &str,
        input: &Value,
        tool: &ToolCallRecord,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let command = input
            .get("command")
            .and_then(Value::as_str)
            .map(String::from);
        let description = input
            .get("description")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(String::from);
        let kind = infer_kind_from_tool(tool, tool_name);
        let task = record_for_background_tool(
            call_id,
            tool,
            if kind == "unknown" { "command" } else { kind },
            command,
            description,
            call_id,
            tool_name,
            now_ms,
        );
        let mut out = Vec::new();
        if !self.handed_off.iter().any(|id| id == call_id) {
            self.handed_off.push(call_id.to_string());
            out.extend(self.started(task));
        }
        out
    }

    /// Called when a backgrounded tool's result arrives (Claude Bash
    /// `run_in_background`). Promotes to the native task id when the result
    /// names one, otherwise records the result as the finish payload.
    pub fn on_background_tool_result(
        &mut self,
        call_id: &str,
        output_text: Option<&str>,
        is_error: bool,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let placeholder = self.tasks.get(call_id).cloned();
        if is_error {
            let error = output_text.filter(|s| !s.trim().is_empty());
            return self.finished(call_id, "failed", None, error, now_ms);
        }
        if let Some(text) = output_text
            && let Some(native_id) = extract_background_task_id(text)
        {
            if native_id == call_id {
                return self.finished(call_id, "completed", None, None, now_ms);
            }
            let mut task = placeholder.unwrap_or_else(|| BackgroundTaskRecord {
                task_id: native_id.clone(),
                kind: "command".to_string(),
                awaited: Some(false),
                needs_user_action: Some(false),
                ..Default::default()
            });
            task.task_id = native_id.clone();
            task.status = "running".to_string();
            task.tool_call_id = Some(call_id.to_string());
            task.native_item_id = Some(call_id.to_string());
            task.provenance = Some("tool_result".to_string());
            task.confidence = Some("strong".to_string());
            let out = self.updated(task);
            // Drop the placeholder entry if it was tracked under the call id.
            if native_id != call_id {
                if self.tasks.remove(call_id).is_some() {
                    let mut out = out;
                    out.push(
                        AdapterEvent::new(BerryEventPayload::BackgroundLost {
                            task_id: call_id.to_string(),
                            reason: Some("promoted".to_string()),
                        })
                        .with_item(call_id.to_string()),
                    );
                    return out;
                }
            }
            return out;
        }
        // The command completed synchronously despite run_in_background.
        vec![]
    }

    /// Adapter handoff for tools still open when a turn reaches a terminal
    /// state (ACP / Codex). Emits `background.started` with
    /// `provenance: adapter_handoff`, `confidence: weak`.
    pub fn handoff_open_tools(
        &mut self,
        tools: &[ToolCallRecord],
        semantic_names: &HashMap<String, String>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let mut out = Vec::new();
        for tool in tools {
            if !matches!(
                tool.status,
                ToolStatus::Pending | ToolStatus::InProgress | ToolStatus::AwaitingApproval
            ) {
                continue;
            }
            if self.handed_off.iter().any(|id| id == &tool.call_id) {
                continue;
            }
            let semantic = semantic_names
                .get(&tool.call_id)
                .cloned()
                .or_else(|| tool.name.clone())
                .unwrap_or_default();
            let kind = infer_kind_from_tool(tool, &semantic);
            let command = tool
                .input
                .as_ref()
                .and_then(|input| get_str(input, &["command", "CommandLine", "cmd"]));
            let description = tool
                .input
                .as_ref()
                .and_then(|input| get_str(input, &["description", "summary"]))
                .or_else(|| tool.title.clone());
            let mut task = record_for_background_tool(
                &tool.call_id,
                tool,
                kind,
                command,
                description,
                &tool.call_id,
                &semantic,
                now_ms,
            );
            task.provenance = Some("adapter_handoff".to_string());
            task.confidence = Some("weak".to_string());
            task.awaited = Some(matches!(kind, "subagent" | "workflow"));
            self.handed_off.push(tool.call_id.clone());
            out.extend(self.started(task));
        }
        out
    }

    /// Project workflow lifecycle events onto background tasks: a
    /// backgrounded workflow (`jobId: workflow-<hex>`) starts a `kind:
    /// workflow` task; its completion/failure/cancellation finishes it.
    pub fn on_workflow_event(
        &mut self,
        payload: &BerryEventPayload,
        call_id: &str,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        match payload {
            BerryEventPayload::WorkflowBackgrounded { workflow } => {
                let Some(job_id) = workflow
                    .job_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return vec![];
                };
                let record = BackgroundTaskRecord {
                    task_id: job_id.to_string(),
                    session_id: workflow.session_id.clone(),
                    turn_id: workflow.turn_id.clone(),
                    kind: "workflow".to_string(),
                    label: workflow.name.clone(),
                    description: workflow.description.clone(),
                    command: None,
                    status: "running".to_string(),
                    awaited: Some(false),
                    needs_user_action: Some(false),
                    parent_task_id: None,
                    native_item_id: Some(call_id.to_string()),
                    tool_call_id: Some(call_id.to_string()),
                    exit_code: None,
                    output_path: workflow.script_path.clone(),
                    stoppable: Some(false),
                    started_at: workflow.started_at.or(Some(now_ms)),
                    settled_at: None,
                    provenance: Some("tool_result".to_string()),
                    confidence: Some("weak".to_string()),
                    ..Default::default()
                };
                if self.tasks.get(job_id).is_some_and(|existing| {
                    existing.status == record.status
                        && existing.label == record.label
                        && existing.kind == record.kind
                }) {
                    return vec![];
                }
                self.started(record)
            }
            BerryEventPayload::WorkflowCompleted { workflow } => {
                match workflow.job_id.as_deref().filter(|s| !s.is_empty()) {
                    Some(job_id) => self.finished(job_id, "completed", None, None, now_ms),
                    None => vec![],
                }
            }
            BerryEventPayload::WorkflowFailed { workflow } => {
                match workflow.job_id.as_deref().filter(|s| !s.is_empty()) {
                    Some(job_id) => self.finished(
                        job_id,
                        "failed",
                        None,
                        workflow.error.as_deref().or(Some("workflow failed")),
                        now_ms,
                    ),
                    None => vec![],
                }
            }
            BerryEventPayload::WorkflowCancelled { workflow } => {
                match workflow.job_id.as_deref().filter(|s| !s.is_empty()) {
                    Some(job_id) => self.finished(job_id, "cancelled", None, None, now_ms),
                    None => vec![],
                }
            }
            _ => vec![],
        }
    }

    /// A warm process keeps its jobs across turns: carry the tasks still
    /// running into this turn's state. Finished/lost tasks are dropped (the
    /// hub already holds their outcome); a snapshot seen before is forgotten.
    pub fn carry_running(&mut self, previous: &mut BackgroundState) {
        for (id, task) in previous.tasks.drain() {
            if task_is_live(&task) {
                self.tasks.insert(id, task);
            }
        }
        self.last_snapshot = None;
        self.handed_off.clear();
    }

    /// Whether any task is still live (running/monitoring/waiting/blocked/unknown).
    pub fn has_live(&self) -> bool {
        self.tasks.values().any(task_is_live)
    }

    /// End of turn / process: every unfinished task becomes `background.lost`.
    pub fn flush_lost(&mut self, reason: &str) -> Vec<AdapterEvent> {
        let ids: Vec<String> = self
            .tasks
            .values()
            .filter(|task| {
                matches!(
                    task.status.as_str(),
                    "running" | "monitoring" | "waiting" | "blocked" | "unknown"
                )
            })
            .map(|task| task.task_id.clone())
            .collect();
        let mut out = Vec::new();
        for id in ids {
            self.tasks.remove(&id);
            out.push(
                AdapterEvent::new(BerryEventPayload::BackgroundLost {
                    task_id: id.clone(),
                    reason: Some(reason.to_string()),
                })
                .with_item(id),
            );
        }
        out
    }
}

/// A task with no terminal outcome yet.
fn task_is_live(task: &BackgroundTaskRecord) -> bool {
    matches!(
        task.status.as_str(),
        "running" | "monitoring" | "waiting" | "blocked" | "unknown"
    )
}

fn merge_task(existing: &mut BackgroundTaskRecord, incoming: &BackgroundTaskRecord) {
    if !incoming.session_id.is_none() {
        existing.session_id = incoming.session_id.clone();
    }
    if !incoming.turn_id.is_none() {
        existing.turn_id = incoming.turn_id.clone();
    }
    if !incoming.kind.is_empty() {
        existing.kind = incoming.kind.clone();
    }
    if incoming.label.is_some() {
        existing.label = incoming.label.clone();
    }
    if incoming.description.is_some() {
        existing.description = incoming.description.clone();
    }
    if incoming.command.is_some() {
        existing.command = incoming.command.clone();
    }
    if !incoming.status.is_empty() {
        existing.status = incoming.status.clone();
    }
    if incoming.awaited.is_some() {
        existing.awaited = incoming.awaited;
    }
    if incoming.needs_user_action.is_some() {
        existing.needs_user_action = incoming.needs_user_action;
    }
    if incoming.parent_task_id.is_some() {
        existing.parent_task_id = incoming.parent_task_id.clone();
    }
    if incoming.native_item_id.is_some() {
        existing.native_item_id = incoming.native_item_id.clone();
    }
    if incoming.tool_call_id.is_some() {
        existing.tool_call_id = incoming.tool_call_id.clone();
    }
    if incoming.exit_code.is_some() {
        existing.exit_code = incoming.exit_code;
    }
    if incoming.output_path.is_some() {
        existing.output_path = incoming.output_path.clone();
    }
    if incoming.stoppable.is_some() {
        existing.stoppable = incoming.stoppable;
    }
    if incoming.started_at.is_some() {
        existing.started_at = incoming.started_at;
    }
    if incoming.settled_at.is_some() {
        existing.settled_at = incoming.settled_at;
    }
    if incoming.provenance.is_some() {
        existing.provenance = incoming.provenance.clone();
    }
    if incoming.confidence.is_some() {
        existing.confidence = incoming.confidence.clone();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_snapshot_parses_tasks_and_replaces() {
        let mut state = BackgroundState::new();
        let frame = json!({
            "type": "system",
            "subtype": "background_tasks_changed",
            "tasks": [
                {"task_id": "bash_1", "task_type": "local_bash", "description": "sleep 10"},
                {"task_id": "wf_1", "task_type": "local_workflow", "description": "nightly"}
            ]
        });
        let tasks = parse_claude_background_tasks(&frame).expect("snapshot");
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].task_id, "bash_1");
        assert_eq!(tasks[0].kind, "command");
        assert_eq!(tasks[0].description.as_deref(), Some("sleep 10"));
        assert_eq!(tasks[0].awaited, Some(false));
        assert_eq!(tasks[0].needs_user_action, Some(false));
        assert_eq!(tasks[0].provenance.as_deref(), Some("provider_snapshot"));
        assert_eq!(tasks[1].kind, "workflow");

        let events = state.snapshot(tasks.clone());
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0].payload,
            BerryEventPayload::BackgroundSnapshot { tasks: t } if t.len() == 2
        ));
        assert!(
            state.snapshot(tasks).is_empty(),
            "identical snapshot folded"
        );
        let empty = state.snapshot(vec![]);
        assert!(matches!(
            &empty[0].payload,
            BerryEventPayload::BackgroundSnapshot { tasks } if tasks.is_empty()
        ));

        // Legacy role-wrapped envelope (agy/CLI forwarding shape).
        let wrapped = json!({
            "role": "agent",
            "content": {"type": "output", "data": {
                "type": "system", "subtype": "background_tasks_changed",
                "tasks": [{"task_id": "t1", "task_type": "local_bash", "description": "x"}]
            }}
        });
        assert!(parse_claude_background_tasks(&wrapped).is_some());
        assert!(parse_claude_background_tasks(&json!({"subtype": "init"})).is_none());
    }

    /// A warm process (dsh) keeps its jobs across turns: what the previous
    /// turn left running is tracked by the next, what it saw to an end is
    /// not carried again, and the next turn's own snapshot is not folded
    /// against the previous turn's.
    #[test]
    fn a_warm_process_carries_the_jobs_still_running_into_its_next_turn() {
        let record = |id: &str, status: &str| {
            let mut task = parse_claude_background_tasks(&json!({
                "type": "system",
                "subtype": "background_tasks_changed",
                "tasks": [{"task_id": id, "task_type": "local_bash", "description": id}]
            }))
            .expect("snapshot")
            .remove(0);
            task.status = status.to_string();
            task
        };
        let mut previous = BackgroundState::new();
        let still = ["running", "monitoring", "waiting", "blocked", "unknown"];
        let over = ["completed", "failed", "lost", "cancelled"];
        for status in still.into_iter().chain(over) {
            previous
                .tasks
                .insert(status.to_string(), record(status, status));
        }
        assert_eq!(
            previous
                .snapshot(previous.tasks.values().cloned().collect())
                .len(),
            1
        );
        previous.handed_off.push("call-1".to_string());

        let mut next = BackgroundState::new();
        next.carry_running(&mut previous);
        let mut kept: Vec<&str> = next.tasks.keys().map(String::as_str).collect();
        kept.sort_unstable();
        let mut expected: Vec<&str> = still.to_vec();
        expected.sort_unstable();
        assert_eq!(kept, expected, "only what is still running is carried");
        assert!(
            previous.tasks.is_empty(),
            "the previous turn holds them no more"
        );
        assert!(
            next.last_snapshot.is_none(),
            "this turn's snapshot is its own"
        );
        assert!(next.handed_off.is_empty(), "this turn hands off anew");

        // Said as this turn's snapshot, and its end reported in this turn.
        assert_eq!(
            next.snapshot(next.tasks.values().cloned().collect()).len(),
            1
        );
        assert!(
            !next
                .finished("running", "completed", None, None, 1)
                .is_empty()
        );
        assert_eq!(
            next.tasks["running"].status, "completed",
            "a job carried is this turn's to end"
        );
    }

    #[test]
    fn task_frames_and_attention_and_lost() {
        let mut state = BackgroundState::new();
        let started = state.handle_claude_task_frame(
            "task_started",
            &json!({"task_id": "t-1", "task_type": "local_agent", "description": "investigate"}),
            100,
        );
        assert!(matches!(
            &started[0].payload,
            BerryEventPayload::BackgroundStarted { task }
                if task.kind == "subagent" && task.awaited == Some(true)
                    && task.needs_user_action == Some(false)
        ));
        let attention = state.handle_claude_task_frame(
            "task_notification",
            &json!({"task_id": "t-1", "status": "needs_user_action", "message": "approve"}),
            200,
        );
        assert!(matches!(
            &attention[0].payload,
            BerryEventPayload::BackgroundAttention { task }
                if task.needs_user_action == Some(true) && task.status == "waiting"
        ));
        let finished = state.handle_claude_task_frame(
            "task_notification",
            &json!({"task_id": "t-1", "status": "completed", "exit_code": 0}),
            300,
        );
        assert!(matches!(
            &finished[0].payload,
            BerryEventPayload::BackgroundFinished { task }
                if task.status == "completed" && task.settled_at == Some(300)
        ));
        assert!(
            state
                .handle_claude_task_frame("task_notification", &json!({}), 301)
                .is_empty()
        );
    }

    #[test]
    fn background_tool_result_promotes_native_task_id() {
        let mut state = BackgroundState::new();
        let tool = ToolCallRecord {
            call_id: "bash-1".into(),
            name: Some("Bash".into()),
            kind: ToolKind::Execute,
            status: ToolStatus::InProgress,
            ..Default::default()
        };
        let input =
            json!({"command": "sleep 30", "run_in_background": true, "description": "keep alive"});
        let started = state.on_background_tool_start("bash-1", "bash", &input, &tool, 10);
        assert!(matches!(
            &started[0].payload,
            BerryEventPayload::BackgroundStarted { task }
                if task.task_id == "bash-1" && task.kind == "command"
                    && task.command.as_deref() == Some("sleep 30")
        ));
        let updated = state.on_background_tool_result(
            "bash-1",
            Some("Command running in background with ID: bash_native1"),
            false,
            20,
        );
        // The placeholder under the call id is retired as the native id is
        // announced — one run is one task in the projection.
        assert_eq!(updated.len(), 2);
        match &updated[0].payload {
            BerryEventPayload::BackgroundUpdated { task } => {
                assert_eq!(task.task_id, "bash_native1");
                assert_eq!(task.tool_call_id.as_deref(), Some("bash-1"));
                assert_eq!(task.status, "running");
            }
            other => panic!("expected background.updated, got {other:?}"),
        }
        assert!(matches!(
            &updated[1].payload,
            BerryEventPayload::BackgroundLost { task_id, reason: Some(r) }
                if task_id == "bash-1" && r == "promoted"
        ));
        let lost = state.flush_lost("process_exit");
        assert_eq!(lost.len(), 1);
        assert!(matches!(
            &lost[0].payload,
            BerryEventPayload::BackgroundLost { task_id, reason: Some(r) }
                if task_id == "bash_native1" && r == "process_exit"
        ));
    }

    #[test]
    fn a_job_takes_over_the_placeholder_its_tool_call_opened() {
        let mut state = BackgroundState::new();
        let tool = ToolCallRecord {
            call_id: "call-1".into(),
            name: Some("bash".into()),
            kind: ToolKind::Execute,
            status: ToolStatus::InProgress,
            ..Default::default()
        };
        let input =
            json!({"command": "deploy", "run_in_background": true, "description": "deploy"});
        assert_eq!(
            state
                .on_background_tool_start("call-1", "bash", &input, &tool, 10)
                .len(),
            1
        );
        let events = state.job_started(BackgroundTaskRecord {
            task_id: "bash-9".into(),
            session_id: Some("s".into()),
            turn_id: Some("t".into()),
            kind: "command".into(),
            label: Some("deploy".into()),
            status: "running".into(),
            tool_call_id: Some("call-1".into()),
            started_at: Some(10),
            ..Default::default()
        });
        assert!(matches!(
            &events[0].payload,
            BerryEventPayload::BackgroundLost { task_id, .. } if task_id == "call-1"
        ));
        assert!(matches!(
            &events[1].payload,
            BerryEventPayload::BackgroundStarted { task } if task.task_id == "bash-9"
        ));
        assert_eq!(state.tasks.len(), 1);
        assert!(state.tasks.contains_key("bash-9"));
    }

    #[test]
    fn adapter_handoff_marks_open_tools_as_background() {
        let mut state = BackgroundState::new();
        let open = ToolCallRecord {
            call_id: "call-7".into(),
            name: Some("bash".into()),
            kind: ToolKind::Execute,
            status: ToolStatus::InProgress,
            input: Some(json!({"command": "tail -f log"})),
            ..Default::default()
        };
        let done = ToolCallRecord {
            call_id: "call-8".into(),
            name: Some("read".into()),
            kind: ToolKind::Read,
            status: ToolStatus::Completed,
            ..Default::default()
        };
        let events = state.handoff_open_tools(&[open.clone(), done], &HashMap::new(), 500);
        assert_eq!(events.len(), 1);
        match &events[0].payload {
            BerryEventPayload::BackgroundStarted { task } => {
                assert_eq!(task.task_id, "call-7");
                assert_eq!(task.kind, "command");
                assert_eq!(task.provenance.as_deref(), Some("adapter_handoff"));
                assert_eq!(task.confidence.as_deref(), Some("weak"));
                assert_eq!(task.awaited, Some(false));
            }
            other => panic!("expected background.started, got {other:?}"),
        }
        // Second handoff for the same call is a no-op.
        assert!(
            state
                .handoff_open_tools(&[open], &HashMap::new(), 501)
                .is_empty()
        );
    }

    #[test]
    fn kind_normalization_and_id_extraction() {
        assert_eq!(normalize_background_kind("local_bash"), "command");
        assert_eq!(normalize_background_kind("local_agent"), "subagent");
        assert_eq!(normalize_background_kind("local_workflow"), "workflow");
        assert_eq!(normalize_background_kind("monitor"), "monitor");
        assert_eq!(normalize_background_kind("mcp_task"), "background_task");
        assert_eq!(normalize_background_kind("something_else"), "unknown");
        assert_eq!(
            extract_background_task_id("Command running in background with ID: bash_1"),
            Some("bash_1".into())
        );
        assert_eq!(
            extract_background_task_id("moved to the background (ID: bash_2)."),
            Some("bash_2".into())
        );
        assert_eq!(extract_background_task_id("plain output"), None);
    }
}
