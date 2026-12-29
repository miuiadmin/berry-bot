//! Subagent-axis event projection (D-09).
//!
//! Sources projected into the unified [`SubagentRecord`] lifecycle:
//!
//! - **Claude** `Task` / `Agent` tool calls (agent id = tool call id) plus
//!   sidechain attribution (`parent_tool_use_id` on stream-json frames is
//!   stamped onto nested events as `source.agent_id`).
//! - **Codex** `collabAgentToolCall` items (`spawn_agent`, `wait_agent`,
//!   `close_agent`, ...): agent ids come from `receiverThreadIds` / the
//!   `agentsStates` map keys.
//! - **ACP / flavors** Task-like tools (`task`, `agent`, `subagent`,
//!   `invoke_subagent`, `spawn_agent`, `cursor/task`, `run_subagent`) —
//!   covers OpenCode child sessions and agy's `invoke_subagent`.
//! - Workflow agents may pass `workflow_id` through to the record.

use std::collections::{HashMap, HashSet};

use berry_protocol::{BerryEventPayload, SubagentRecord};
use serde_json::Value;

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

fn get_str_map(map: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| map.get(*key).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn get_bool(value: &Value, keys: &[&str]) -> Option<bool> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_bool))
}

/// Truncate a display title to 100 characters (legacy `subagentTitle`).
fn truncate_title(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(100).collect()
}

/// True when a tool name identifies a subagent invocation. Mirrors the
/// legacy `isSubagentToolName` (Task/Agent and `Task:`/`Agent:` prefixed
/// names) plus the ACP/agy/Codex spawn tool names.
pub fn is_subagent_tool_name(name: &str) -> bool {
    let trimmed = name.trim();
    let lower = trimmed.to_ascii_lowercase();
    let stripped = lower.strip_prefix("functions.").unwrap_or(&lower);
    matches!(
        stripped,
        "task"
            | "agent"
            | "subagent"
            | "subagent_fork"
            | "invoke_subagent"
            | "spawn_agent"
            | "subagent_spawn"
            | "run_subagent"
            | "cursor/task"
    ) || stripped.starts_with("task:")
        || stripped.starts_with("agent:")
        || stripped.starts_with("subagent:")
}

fn summarize_input(input: Option<&Value>) -> Option<String> {
    let input = input?;
    let explicit = get_str(input, &["description", "summary", "title"]);
    if let Some(explicit) = explicit {
        return Some(truncate_title(&explicit));
    }
    let prompt = get_str(input, &["prompt", "message"]);
    if let Some(prompt) = prompt {
        return Some(truncate_title(&prompt));
    }
    get_str(input, &["subagent_type", "agent_type", "type"])
}

/// Build the initial record for a subagent tool call.
#[allow(clippy::too_many_arguments)]
pub fn subagent_record_from_tool(
    call_id: &str,
    input: Option<&Value>,
    turn_id: &str,
    session_id: &str,
    driver: &str,
    model: Option<&str>,
    workflow_id: Option<&str>,
) -> SubagentRecord {
    let prompt = input.and_then(|v| get_str(v, &["prompt", "message"]));
    let agent_type = input.and_then(|v| get_str(v, &["subagent_type", "agent_type", "type"]));
    let title = summarize_input(input)
        .or_else(|| agent_type.clone())
        .unwrap_or_else(|| "Agent".to_string());
    let model = input
        .and_then(|v| get_str(v, &["model"]))
        .or_else(|| model.map(String::from));
    SubagentRecord {
        agent_id: call_id.to_string(),
        parent_agent_id: None,
        session_id: (!session_id.is_empty()).then(|| session_id.to_string()),
        turn_id: (!turn_id.is_empty()).then(|| turn_id.to_string()),
        origin: Some("provider_native".to_string()),
        driver: Some(driver.to_string()),
        title: Some(title),
        prompt,
        agent_type,
        model,
        status: "running".to_string(),
        workflow_id: workflow_id.map(String::from),
        result: None,
        error: None,
        tokens: None,
        ..Default::default()
    }
}

fn output_text(output: &Value) -> Option<String> {
    match output {
        Value::Null => None,
        Value::String(text) => Some(text.clone()).filter(|t| !t.is_empty()),
        other => Some(other.to_string()).filter(|t| !t.is_empty()),
    }
}

/// Per-turn subagent projection tracker.
#[derive(Debug, Default)]
pub struct SubagentState {
    pub active: HashMap<String, SubagentRecord>,
    last_emitted: HashMap<String, Value>,
    /// Subagents that have reached a terminal event this turn: a live
    /// snapshot trailing its end must not reopen one.
    terminal: HashSet<String>,
    /// The attempt whose cumulative snapshots the live fields hold, per
    /// subagent: a new attempt (a retry) starts its text afresh.
    live_attempts: HashMap<String, String>,
}

impl SubagentState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Emit one subagent event, keeping the terminal set in step with the
    /// lifecycle (a started record is live again; a terminal one stays shut).
    fn emit(
        &mut self,
        payload: BerryEventPayload,
        item_id: &str,
        force: bool,
    ) -> Vec<AdapterEvent> {
        match &payload {
            BerryEventPayload::SubagentStarted { .. } => {
                self.terminal.remove(item_id);
                self.live_attempts.remove(item_id);
            }
            BerryEventPayload::SubagentCompleted { .. }
            | BerryEventPayload::SubagentFailed { .. }
            | BerryEventPayload::SubagentCancelled { .. } => {
                self.terminal.insert(item_id.to_string());
                self.live_attempts.remove(item_id);
            }
            _ => {}
        }
        if !force && let Ok(value) = serde_json::to_value(&payload) {
            if self.last_emitted.get(item_id) == Some(&value) {
                return vec![];
            }
            self.last_emitted.insert(item_id.to_string(), value);
        } else if let Ok(value) = serde_json::to_value(&payload) {
            self.last_emitted.insert(item_id.to_string(), value);
        }
        vec![AdapterEvent::new(payload).with_item(item_id.to_string())]
    }

    /// Start tracking a subagent tool call.
    #[allow(clippy::too_many_arguments)]
    pub fn on_tool_start(
        &mut self,
        call_id: &str,
        tool_name: &str,
        input: Option<&Value>,
        turn_id: &str,
        session_id: &str,
        driver: &str,
        model: Option<&str>,
        workflow_id: Option<&str>,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let _ = now_ms;
        if !is_subagent_tool_name(tool_name) {
            return vec![];
        }
        if self.active.contains_key(call_id) {
            return vec![];
        }
        let record = subagent_record_from_tool(
            call_id,
            input,
            turn_id,
            session_id,
            driver,
            model,
            workflow_id,
        );
        self.active.insert(call_id.to_string(), record.clone());
        self.emit(
            BerryEventPayload::SubagentStarted { subagent: record },
            call_id,
            true,
        )
    }

    /// Emit `subagent.updated` for a change to a tracked subagent.
    pub fn updated(&mut self, record: SubagentRecord) -> Vec<AdapterEvent> {
        let agent_id = record.agent_id.clone();
        self.active.insert(agent_id.clone(), record.clone());
        self.emit(
            BerryEventPayload::SubagentUpdated { subagent: record },
            &agent_id,
            true,
        )
    }

    /// Whether this subagent has already ended this turn.
    pub fn is_terminal(&self, agent_id: &str) -> bool {
        self.terminal.contains(agent_id)
    }

    /// A tracked subagent's live answer changed: fold the cumulative text
    /// and/or reasoning into its record and say `subagent.updated` when
    /// anything changed. A subagent already ended ignores late snapshots.
    pub fn update_live(
        &mut self,
        agent_id: &str,
        attempt_id: Option<&str>,
        text: Option<&str>,
        reasoning: Option<&str>,
    ) -> Vec<AdapterEvent> {
        if self.terminal.contains(agent_id) {
            return vec![];
        }
        let Some(record) = self.active.get_mut(agent_id) else {
            return vec![];
        };
        let mut changed = false;
        // A new attempt keeps its own cumulative text: what an earlier
        // attempt said is not the start of this one.
        if let Some(attempt_id) = attempt_id
            && self.live_attempts.get(agent_id).map(String::as_str) != Some(attempt_id)
        {
            self.live_attempts
                .insert(agent_id.to_string(), attempt_id.to_string());
            if record.live_text.is_some() || record.live_reasoning.is_some() {
                changed = true;
            }
            record.live_text = None;
            record.live_reasoning = None;
        }
        if let Some(text) = text
            && record.live_text.as_deref() != Some(text)
        {
            record.live_text = Some(text.to_string());
            changed = true;
        }
        if let Some(reasoning) = reasoning
            && record.live_reasoning.as_deref() != Some(reasoning)
        {
            record.live_reasoning = Some(reasoning.to_string());
            changed = true;
        }
        if !changed {
            return vec![];
        }
        let record = record.clone();
        self.updated(record)
    }

    /// Finish a tracked subagent tool call (`subagent.completed` /
    /// `subagent.failed`).
    pub fn on_tool_end(
        &mut self,
        call_id: &str,
        output: Option<&Value>,
        is_error: bool,
    ) -> Vec<AdapterEvent> {
        let Some(mut record) = self.active.remove(call_id) else {
            return vec![];
        };
        record.live_text = None;
        record.live_reasoning = None;
        let text = output.and_then(output_text);
        if is_error {
            record.status = "failed".to_string();
            record.error = Some(
                text.filter(|t| !t.trim().is_empty())
                    .unwrap_or_else(|| "subagent failed".to_string()),
            );
            self.emit(
                BerryEventPayload::SubagentFailed { subagent: record },
                call_id,
                true,
            )
        } else {
            record.status = "completed".to_string();
            record.result = text;
            self.emit(
                BerryEventPayload::SubagentCompleted { subagent: record },
                call_id,
                true,
            )
        }
    }

    /// Cancel a tracked subagent (tool cancelled).
    pub fn on_cancelled(&mut self, call_id: &str, reason: Option<&str>) -> Vec<AdapterEvent> {
        let Some(mut record) = self.active.remove(call_id) else {
            return vec![];
        };
        record.live_text = None;
        record.live_reasoning = None;
        record.status = "cancelled".to_string();
        record.error = reason.map(String::from);
        self.emit(
            BerryEventPayload::SubagentCancelled { subagent: record },
            call_id,
            true,
        )
    }

    /// Turn ended while subagents were still running: terminalize them so no
    /// subagent card is left open across turns.
    pub fn flush(&mut self) -> Vec<AdapterEvent> {
        let ids: Vec<String> = self.active.keys().cloned().collect();
        let mut out = Vec::new();
        for agent_id in ids {
            if let Some(mut record) = self.active.remove(&agent_id) {
                record.status = "cancelled".to_string();
                record.error = Some("turn ended before subagent finished".to_string());
                // What the child said before the turn ended is kept, as a
                // cancelled run's result, rather than in the live fields.
                if record.result.is_none() {
                    record.result = record.live_text.take();
                }
                record.live_text = None;
                record.live_reasoning = None;
                out.extend(self.emit(
                    BerryEventPayload::SubagentCancelled { subagent: record },
                    &agent_id,
                    true,
                ));
            }
        }
        out
    }

    /// Project one Codex `collabAgentToolCall` item (`item/started` or
    /// `item/completed`) into `subagent.*` events.
    pub fn codex_collab_item(
        &mut self,
        item: &Value,
        started: bool,
        turn_id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Vec<AdapterEvent> {
        let Some(tool_name) = codex_collab_tool_name(item) else {
            return vec![];
        };
        let targets = extract_string_array(
            item.get("receiverThreadIds")
                .or_else(|| item.get("receiver_thread_ids"))
                .or_else(|| item.get("targets")),
        );
        let agents_states = item
            .get("agentsStates")
            .or_else(|| item.get("agents_states"))
            .and_then(Value::as_object);

        let prompt = get_str(item, &["prompt", "message"]);
        let agent_type = get_str(item, &["agentType", "agent_type"]);
        let model = get_str(item, &["model"]);

        let make_record = |agent_id: &str, status: &str, message: Option<&str>| -> SubagentRecord {
            let title = prompt
                .as_deref()
                .map(truncate_title)
                .or_else(|| Some("Agent".to_string()));
            SubagentRecord {
                agent_id: agent_id.to_string(),
                parent_agent_id: None,
                session_id: (!session_id.is_empty()).then(|| session_id.to_string()),
                turn_id: (!turn_id.is_empty()).then(|| turn_id.to_string()),
                origin: Some("provider_native".to_string()),
                driver: Some("codex".to_string()),
                title,
                prompt: prompt.clone(),
                agent_type: agent_type.clone(),
                model: model.clone(),
                status: status.to_string(),
                workflow_id: None,
                result: (status == "completed")
                    .then(|| message.map(String::from))
                    .flatten(),
                error: matches!(status, "failed" | "cancelled")
                    .then(|| message.map(String::from))
                    .flatten(),
                tokens: None,
                ..Default::default()
            }
        };

        let mut out = Vec::new();
        if started {
            if matches!(tool_name.as_str(), "spawn_agent" | "resume_agent") {
                let mut ids = targets.clone();
                if ids.is_empty()
                    && let Some(states) = agents_states
                {
                    ids.extend(states.keys().cloned());
                }
                for agent_id in ids {
                    let state = agents_states.and_then(|states| states.get(&agent_id));
                    let status = state.map(codex_agent_status).unwrap_or("running");
                    if status == "running" && self.active.contains_key(&agent_id) {
                        continue;
                    }
                    let message = state.and_then(codex_agent_message);
                    let record = make_record(&agent_id, status, message.as_deref());
                    if !self.active.contains_key(&agent_id) {
                        self.active.insert(agent_id.clone(), record.clone());
                        out.extend(self.emit(
                            BerryEventPayload::SubagentStarted { subagent: record },
                            &agent_id,
                            true,
                        ));
                    } else {
                        out.extend(self.emit(
                            BerryEventPayload::SubagentUpdated { subagent: record },
                            &agent_id,
                            true,
                        ));
                    }
                }
            }
            let _ = now_ms;
            return out;
        }

        // item/completed
        match tool_name.as_str() {
            "spawn_agent" | "resume_agent" => {
                let mut ids: Vec<String> = agents_states
                    .map(|states| states.keys().cloned().collect())
                    .unwrap_or_default();
                for target in &targets {
                    if !ids.contains(target) {
                        ids.push(target.clone());
                    }
                }
                if ids.is_empty() {
                    return vec![];
                }
                for agent_id in ids {
                    let state = agents_states.and_then(|states| states.get(&agent_id));
                    let status = state.map(codex_agent_status).unwrap_or_else(|| {
                        let item_status = get_str(item, &["status", "state"])
                            .map(|s| normalize_status(&s))
                            .unwrap_or_default();
                        if matches!(item_status.as_str(), "failed" | "error") {
                            "failed"
                        } else if matches!(item_status.as_str(), "cancelled" | "canceled") {
                            "cancelled"
                        } else {
                            "running"
                        }
                    });
                    let message = state.and_then(codex_agent_message);
                    let record = make_record(&agent_id, status, message.as_deref());
                    if status == "running" && self.active.contains_key(&agent_id) {
                        continue;
                    }
                    if status == "running" {
                        self.active.insert(agent_id.clone(), record.clone());
                        out.extend(self.emit(
                            BerryEventPayload::SubagentStarted { subagent: record },
                            &agent_id,
                            true,
                        ));
                    } else {
                        self.active.remove(&agent_id);
                        out.extend(self.emit_terminal(record, &agent_id));
                    }
                }
            }
            "wait_agent" | "close_agent" | "send_input" | "followup_task" | "interrupt_agent" => {
                if let Some(states) = agents_states {
                    for (agent_id, state) in states {
                        let status = codex_agent_status(state);
                        let message = codex_agent_message(state);
                        let record = make_record(agent_id, status, message.as_deref());
                        if status == "running" {
                            self.active.insert(agent_id.clone(), record.clone());
                            out.extend(self.emit(
                                BerryEventPayload::SubagentUpdated { subagent: record },
                                agent_id,
                                true,
                            ));
                        } else {
                            self.active.remove(agent_id);
                            out.extend(self.emit_terminal(record, agent_id));
                        }
                    }
                } else if tool_name == "close_agent" && !targets.is_empty() {
                    for agent_id in &targets {
                        let record = make_record(agent_id, "cancelled", Some("closed"));
                        self.active.remove(agent_id);
                        out.extend(self.emit_terminal(record, agent_id));
                    }
                }
            }
            _ => {}
        }
        out
    }

    /// Insert and emit `subagent.started` for a pre-built record (Codex
    /// raw function-call spawns, workflow agents, ...).
    pub fn start_record(&mut self, record: SubagentRecord) -> Vec<AdapterEvent> {
        let agent_id = record.agent_id.clone();
        if self.active.contains_key(&agent_id) || agent_id.is_empty() {
            return vec![];
        }
        self.terminal.remove(&agent_id);
        self.active.insert(agent_id.clone(), record.clone());
        self.emit(
            BerryEventPayload::SubagentStarted { subagent: record },
            &agent_id,
            true,
        )
    }

    /// Finish a subagent by id (for sources that only carry the agent id on
    /// completion, e.g. Codex raw function_call_output).
    pub fn finish_by_id(
        &mut self,
        agent_id: &str,
        output: Option<&str>,
        is_error: bool,
    ) -> Vec<AdapterEvent> {
        let Some(mut record) = self.active.remove(agent_id) else {
            return vec![];
        };
        // What the child streamed is the full answer; the end notice only
        // carries a short tail of it. Prefer the live text when there is one.
        let full = record
            .live_text
            .take()
            .filter(|text| !text.trim().is_empty());
        record.live_reasoning = None;
        if is_error {
            record.status = "failed".to_string();
            record.error = Some(
                output
                    .filter(|text| !text.trim().is_empty())
                    .unwrap_or("subagent failed")
                    .to_string(),
            );
            self.emit(
                BerryEventPayload::SubagentFailed { subagent: record },
                agent_id,
                true,
            )
        } else {
            record.status = "completed".to_string();
            record.result =
                full.or_else(|| output.filter(|text| !text.is_empty()).map(String::from));
            self.emit(
                BerryEventPayload::SubagentCompleted { subagent: record },
                agent_id,
                true,
            )
        }
    }

    /// Mirror workflow agents onto `subagent.*` events (workflowId links the
    /// child record back to its WorkflowRecord).
    pub fn sync_workflow_agents(
        &mut self,
        workflow: &berry_protocol::WorkflowRecord,
        terminal: Option<&str>,
        driver: &str,
        turn_id: &str,
        session_id: &str,
    ) -> Vec<AdapterEvent> {
        let mut out = Vec::new();
        for agent in &workflow.agents {
            let agent_id = format!("{}:{}", workflow.workflow_id, agent.label);
            match terminal {
                Some(status) => {
                    let Some(mut record) = self.active.remove(&agent_id) else {
                        continue;
                    };
                    record.status = status.to_string();
                    match status {
                        "failed" => {
                            record.error = workflow
                                .error
                                .clone()
                                .or_else(|| Some("workflow failed".to_string()));
                            out.extend(self.emit(
                                BerryEventPayload::SubagentFailed { subagent: record },
                                &agent_id,
                                true,
                            ));
                        }
                        "cancelled" => {
                            record.error = workflow.error.clone();
                            out.extend(self.emit(
                                BerryEventPayload::SubagentCancelled { subagent: record },
                                &agent_id,
                                true,
                            ));
                        }
                        _ => {
                            record.status = "completed".to_string();
                            record.result = workflow.return_value.clone();
                            out.extend(self.emit(
                                BerryEventPayload::SubagentCompleted { subagent: record },
                                &agent_id,
                                true,
                            ));
                        }
                    }
                }
                None => {
                    if self.active.contains_key(&agent_id) {
                        continue;
                    }
                    let status = match agent.state.as_deref() {
                        Some("completed") => "completed",
                        Some("failed") => "failed",
                        Some("cancelled") => "cancelled",
                        _ => "running",
                    };
                    let record = SubagentRecord {
                        agent_id: agent_id.clone(),
                        parent_agent_id: None,
                        session_id: (!session_id.is_empty()).then(|| session_id.to_string()),
                        turn_id: (!turn_id.is_empty()).then(|| turn_id.to_string()),
                        origin: Some("provider_native".to_string()),
                        driver: Some(driver.to_string()),
                        title: Some(agent.label.clone()),
                        prompt: agent.prompt.clone(),
                        agent_type: workflow.name.clone(),
                        model: agent.model.clone(),
                        status: status.to_string(),
                        workflow_id: Some(workflow.workflow_id.clone()),
                        result: agent.result.clone(),
                        error: agent.error.clone(),
                        tokens: agent.tokens,
                        ..Default::default()
                    };
                    if status == "running" {
                        self.active.insert(agent_id.clone(), record.clone());
                        out.extend(self.emit(
                            BerryEventPayload::SubagentStarted { subagent: record },
                            &agent_id,
                            true,
                        ));
                    } else {
                        out.extend(self.emit_terminal(record, &agent_id));
                    }
                }
            }
        }
        out
    }

    /// Project a batch of workflow events onto the subagent lifecycle.
    pub fn project_workflow_events(
        &mut self,
        events: &[AdapterEvent],
        driver: &str,
        turn_id: &str,
        session_id: &str,
    ) -> Vec<AdapterEvent> {
        let mut out = Vec::new();
        for event in events {
            match &event.payload {
                BerryEventPayload::WorkflowStarted { workflow }
                | BerryEventPayload::WorkflowUpdated { workflow }
                | BerryEventPayload::WorkflowBackgrounded { workflow } => {
                    out.extend(
                        self.sync_workflow_agents(workflow, None, driver, turn_id, session_id),
                    );
                }
                BerryEventPayload::WorkflowCompleted { workflow } => {
                    out.extend(self.sync_workflow_agents(
                        workflow,
                        Some("completed"),
                        driver,
                        turn_id,
                        session_id,
                    ));
                }
                BerryEventPayload::WorkflowFailed { workflow } => {
                    out.extend(self.sync_workflow_agents(
                        workflow,
                        Some("failed"),
                        driver,
                        turn_id,
                        session_id,
                    ));
                }
                BerryEventPayload::WorkflowCancelled { workflow } => {
                    out.extend(self.sync_workflow_agents(
                        workflow,
                        Some("cancelled"),
                        driver,
                        turn_id,
                        session_id,
                    ));
                }
                _ => {}
            }
        }
        out
    }

    fn emit_terminal(&mut self, record: SubagentRecord, key: &str) -> Vec<AdapterEvent> {
        let payload = match record.status.as_str() {
            "failed" => BerryEventPayload::SubagentFailed { subagent: record },
            "cancelled" => BerryEventPayload::SubagentCancelled { subagent: record },
            _ => BerryEventPayload::SubagentCompleted { subagent: record },
        };
        self.emit(payload, key, true)
    }
}

fn extract_string_array(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}

fn normalize_status(raw: &str) -> String {
    raw.trim().to_ascii_lowercase().replace([' ', '-'], "_")
}

/// Canonical Codex collab agent tool name (`spawn_agent`, `wait_agent`, ...).
pub fn codex_collab_tool_name(item: &Value) -> Option<String> {
    let raw = get_str(item, &["tool", "name", "toolName", "tool_name"])?;
    let folded: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    match folded.as_str() {
        "spawnagent" | "spawn" => Some("spawn_agent".into()),
        "sendinput" | "sendmessage" => Some("send_input".into()),
        "waitagent" | "wait" => Some("wait_agent".into()),
        "closeagent" | "close" => Some("close_agent".into()),
        "resumeagent" | "resume" => Some("resume_agent".into()),
        "interruptagent" | "interrupt" => Some("interrupt_agent".into()),
        "listagents" => Some("list_agents".into()),
        "followuptask" | "assigntask" => Some("followup_task".into()),
        _ => None,
    }
}

/// Map a Codex agent state value (object or string) to a unified status.
pub fn codex_agent_status(value: &Value) -> &'static str {
    if let Some(text) = value.as_str() {
        let folded = normalize_status(text).replace('_', "");
        return match folded.as_str() {
            "completed" | "complete" | "done" => "completed",
            "failed" | "error" | "notfound" => "failed",
            "canceled" | "cancelled" => "cancelled",
            _ => "running",
        };
    }
    let Some(obj) = value.as_object() else {
        return "running";
    };
    if let Some(completed) = get_bool(value, &["completed", "done"])
        && completed
    {
        return "completed";
    }
    if get_str_map(obj, &["failed", "error"]).is_some() {
        return "failed";
    }
    if get_str_map(obj, &["canceled", "cancelled"]).is_some() {
        return "cancelled";
    }
    if let Some(raw) = get_str_map(obj, &["status", "state"]) {
        let folded = normalize_status(&raw).replace('_', "");
        return match folded.as_str() {
            "completed" | "complete" | "done" => "completed",
            "failed" | "error" | "notfound" => "failed",
            "canceled" | "cancelled" => "cancelled",
            _ => "running",
        };
    }
    "running"
}

/// Extract a message/result/error string from a Codex agent state value.
pub fn codex_agent_message(value: &Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        return Some(text.to_string());
    }
    let obj = value.as_object()?;
    for key in [
        "message",
        "output",
        "result",
        "finalMessage",
        "final_message",
        "completed",
        "failed",
        "canceled",
        "cancelled",
    ] {
        if let Some(text) = obj.get(key).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::ToolKind;
    use serde_json::json;

    #[test]
    fn subagent_tool_name_detection_matches_legacy_and_flavors() {
        for name in [
            "Task",
            "Agent",
            "task",
            "agent",
            "Task:Explore",
            "agent:review",
            "invoke_subagent",
            "spawn_agent",
            "subagent",
            "cursor/task",
            "functions.task",
        ] {
            assert!(
                is_subagent_tool_name(name),
                "{name} should be a subagent tool"
            );
        }
        for name in ["task_status", "list_agents", "user-agent", "read", ""] {
            assert!(
                !is_subagent_tool_name(name),
                "{name} should not be a subagent tool"
            );
        }
        let _ = ToolKind::Subagent;
    }

    #[test]
    fn tool_lifecycle_projects_started_completed_failed_cancelled() {
        let mut state = SubagentState::new();
        let input = json!({
            "description": "Explore repo",
            "prompt": "find the entry point",
            "subagent_type": "Explore",
            "model": "claude-haiku"
        });
        let started = state.on_tool_start(
            "toolu_1",
            "Task",
            Some(&input),
            "turn_1",
            "sess-1",
            "claude",
            None,
            None,
            100,
        );
        assert_eq!(started.len(), 1);
        assert_eq!(started[0].native_item_id.as_deref(), Some("toolu_1"));
        match &started[0].payload {
            BerryEventPayload::SubagentStarted { subagent } => {
                assert_eq!(subagent.agent_id, "toolu_1");
                assert_eq!(subagent.title.as_deref(), Some("Explore repo"));
                assert_eq!(subagent.prompt.as_deref(), Some("find the entry point"));
                assert_eq!(subagent.agent_type.as_deref(), Some("Explore"));
                assert_eq!(subagent.model.as_deref(), Some("claude-haiku"));
                assert_eq!(subagent.driver.as_deref(), Some("claude"));
                assert_eq!(subagent.status, "running");
            }
            other => panic!("expected subagent.started, got {other:?}"),
        }
        let completed = state.on_tool_end("toolu_1", Some(&json!("done")), false);
        assert!(matches!(
            &completed[0].payload,
            BerryEventPayload::SubagentCompleted { subagent }
                if subagent.result.as_deref() == Some("done") && subagent.status == "completed"
        ));

        let _ = state.on_tool_start(
            "toolu_2",
            "Agent:review",
            Some(&json!({"prompt": "check"})),
            "turn_1",
            "sess-1",
            "claude",
            None,
            None,
            101,
        );
        let failed = state.on_tool_end("toolu_2", Some(&json!("boom")), true);
        assert!(matches!(
            &failed[0].payload,
            BerryEventPayload::SubagentFailed { subagent } if subagent.error.as_deref() == Some("boom")
        ));

        let _ = state.on_tool_start(
            "call-3",
            "invoke_subagent",
            Some(&json!({"Role": "Researcher"})),
            "turn_1",
            "sess-1",
            "agy",
            None,
            None,
            102,
        );
        let cancelled = state.on_cancelled("call-3", Some("user aborted"));
        assert!(matches!(
            &cancelled[0].payload,
            BerryEventPayload::SubagentCancelled { subagent } if subagent.status == "cancelled"
        ));
    }

    #[test]
    fn codex_collab_agent_lifecycle() {
        let mut state = SubagentState::new();
        // item/started spawn_agent with a known target id.
        let started = state.codex_collab_item(
            &json!({
                "id": "call-1",
                "type": "collabAgentToolCall",
                "tool": "spawn_agent",
                "receiverThreadIds": ["agent-1"],
                "prompt": "investigate the test failure",
                "agentType": "explorer",
                "model": "gpt-5"
            }),
            true,
            "turn-1",
            "sess-1",
            10,
        );
        assert_eq!(started.len(), 1);
        match &started[0].payload {
            BerryEventPayload::SubagentStarted { subagent } => {
                assert_eq!(subagent.agent_id, "agent-1");
                assert_eq!(subagent.driver.as_deref(), Some("codex"));
                assert_eq!(subagent.agent_type.as_deref(), Some("explorer"));
                assert_eq!(subagent.model.as_deref(), Some("gpt-5"));
                assert_eq!(subagent.status, "running");
            }
            other => panic!("expected subagent.started, got {other:?}"),
        }
        // wait_agent completion reports agentsStates per agent.
        let waited = state.codex_collab_item(
            &json!({
                "id": "call-2",
                "type": "collabAgentToolCall",
                "tool": "wait_agent",
                "agentsStates": {
                    "agent-1": {"status": "completed", "message": "found it"}
                }
            }),
            false,
            "turn-1",
            "sess-1",
            20,
        );
        assert_eq!(waited.len(), 1);
        assert!(matches!(
            &waited[0].payload,
            BerryEventPayload::SubagentCompleted { subagent }
                if subagent.agent_id == "agent-1" && subagent.result.as_deref() == Some("found it")
        ));

        // spawn_agent completion with failed state.
        let failed = state.codex_collab_item(
            &json!({
                "id": "call-3",
                "type": "collabAgentToolCall",
                "tool": "spawn_agent",
                "receiverThreadIds": ["agent-2"],
                "agentsStates": {"agent-2": {"status": "failed", "message": "crashed"}}
            }),
            false,
            "turn-1",
            "sess-1",
            30,
        );
        assert!(matches!(
            &failed[0].payload,
            BerryEventPayload::SubagentFailed { subagent }
                if subagent.agent_id == "agent-2" && subagent.error.as_deref() == Some("crashed")
        ));

        // close_agent without agentsStates cancels the target.
        let closed = state.codex_collab_item(
            &json!({"tool": "close_agent", "receiverThreadIds": ["agent-3"]}),
            false,
            "turn-1",
            "sess-1",
            40,
        );
        assert!(matches!(
            &closed[0].payload,
            BerryEventPayload::SubagentCancelled { subagent } if subagent.agent_id == "agent-3"
        ));
    }

    #[test]
    fn flush_terminalizes_open_subagents() {
        let mut state = SubagentState::new();
        let _ = state.on_tool_start(
            "call-x",
            "Task",
            Some(&json!({"prompt": "work"})),
            "turn_1",
            "sess-1",
            "claude",
            None,
            None,
            1,
        );
        let flushed = state.flush();
        assert_eq!(flushed.len(), 1);
        assert!(matches!(
            &flushed[0].payload,
            BerryEventPayload::SubagentCancelled { subagent } if subagent.status == "cancelled"
        ));
    }
}
