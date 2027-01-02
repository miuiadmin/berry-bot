//! The one deterministic session event reducer (`2.2-W1-01`).
//!
//! `SessionProjection::apply_event` folds all 78 [`BerryEventPayload`]
//! variants (unknown/future payloads are safe no-ops) into one canonical
//! state. `berry-store` persists this projection, `berry-client-kernel` embeds
//! it as the shared state source plus client-only timeline/resolution fields,
//! and `berry-client-wasm` exposes the same state through the client core.

mod apply;
mod status;
pub mod types;

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, CommandRunRecord, ErrorRecord, PermissionRequestRecord,
    QuestionRecord, ScheduledTaskView, SubagentRecord, ToolCallRecord, ToolStatus, WorkflowRecord,
};
pub use berry_protocol::{
    close_subagent_record, close_tool_record, close_workflow_record, merge_tool_record,
    tool_reading,
};

pub use status::status_summary;
pub use types::*;

pub fn ts_opt(timestamp: i64) -> Option<i64> {
    if timestamp == 0 {
        None
    } else {
        Some(timestamp)
    }
}

fn resolve_turn_id(event: &BerryEvent) -> String {
    event
        .turn_id
        .clone()
        .or_else(|| event.source.native_turn_id.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("turn_{}", event.event_id))
}

pub(crate) fn truncate_front<T>(items: &mut Vec<T>, max: usize) {
    if items.len() > max {
        let excess = items.len() - max;
        items.drain(0..excess);
    }
}

impl SessionProjection {
    /// Fold the events of a session's current epoch (ascending `seq` order).
    pub fn rebuild_from_events<'a>(events: impl IntoIterator<Item = &'a BerryEvent>) -> Self {
        let mut projection = Self::default();
        for event in events {
            projection.apply_event(event);
        }
        projection
    }

    /// Clear everything derived from the event log while keeping session
    /// metadata (`state`/`mode`/`config`/`catalog`) — the contract the client
    /// state machine uses on an epoch bump / resync reset.
    pub fn reset_volatile_keep_metadata(&mut self) {
        let state = self.state.take();
        let mode = self.mode.take();
        let config = self.config.take();
        let catalog = self.catalog.take();
        *self = Self {
            state,
            mode,
            config,
            catalog,
            ..Default::default()
        };
    }

    /// Reconcile persisted records from before the turn-boundary close rule
    /// existed: a workflow or subagent still marked open whose turn already
    /// appears in the ended turn history is closed with that turn's end
    /// timestamp and outcome.
    pub fn reconcile_open_threads(&mut self) {
        use berry_protocol::{sanitize_subagent_record, sanitize_workflow_record};
        for workflow in &mut self.workflows {
            sanitize_workflow_record(workflow);
            if berry_protocol::workflow_status_is_terminal(&workflow.status) {
                continue;
            }
            let ended = match workflow.turn_id.as_deref() {
                Some(id) => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| {
                        turn.turn_id == id && (turn.ended_at.is_some() || turn.outcome.is_some())
                    })
                    .cloned(),
                None if self.active_turn.is_none() => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| turn.ended_at.is_some() || turn.outcome.is_some())
                    .cloned(),
                None => None,
            };
            if let Some(turn) = ended {
                let outcome = turn.outcome.as_deref().unwrap_or("completed");
                let close_background = outcome != "completed"
                    || turn.stop_reason.as_deref() == Some("runner_restarted");
                close_workflow_record(
                    workflow,
                    turn.ended_at.or(turn.started_at),
                    close_background,
                );
            }
        }
        for subagent in &mut self.subagents {
            sanitize_subagent_record(subagent);
            if berry_protocol::subagent_status_is_terminal(&subagent.status) {
                continue;
            }
            let ended = match subagent.turn_id.as_deref() {
                Some(id) => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| {
                        turn.turn_id == id && (turn.ended_at.is_some() || turn.outcome.is_some())
                    })
                    .cloned(),
                None if self.active_turn.is_none() => self
                    .turns
                    .iter()
                    .rev()
                    .find(|turn| turn.ended_at.is_some() || turn.outcome.is_some())
                    .cloned(),
                None => None,
            };
            if let Some(turn) = ended {
                close_subagent_record(subagent, turn.ended_at.or(turn.started_at));
            }
        }
    }

    // -- commands -----------------------------------------------------------

    pub(crate) fn upsert_command(&mut self, record: CommandRunRecord) {
        if let Some(existing) = self
            .commands
            .iter_mut()
            .find(|item| item.command_id == record.command_id)
        {
            *existing = record;
        } else {
            self.commands.push(record);
        }
        truncate_front(&mut self.commands, MAX_PROJECTED_COMMANDS);
    }

    // -- permissions / questions -------------------------------------------

    pub(crate) fn upsert_permission(&mut self, request: &PermissionRequestRecord) {
        if let Some(existing) = self
            .pending_permissions
            .iter_mut()
            .find(|r| r.request_id == request.request_id)
        {
            *existing = request.clone();
        } else {
            self.pending_permissions.push(request.clone());
        }
        self.pending_permissions
            .sort_by(|a, b| a.request_id.cmp(&b.request_id));
    }

    pub(crate) fn upsert_question(&mut self, question: &QuestionRecord) {
        if let Some(existing) = self
            .questions
            .iter_mut()
            .find(|q| q.request_id == question.request_id)
        {
            *existing = question.clone();
        } else {
            self.questions.push(question.clone());
        }
        self.questions
            .sort_by(|a, b| a.request_id.cmp(&b.request_id));
    }

    // -- workflow helpers ---------------------------------------------------

    pub(crate) fn apply_workflow(
        &mut self,
        event: &BerryEvent,
        incoming: &WorkflowRecord,
        implied_status: &str,
    ) -> String {
        let workflow_id = incoming.workflow_id.clone();
        let existing_index = self
            .workflows
            .iter()
            .position(|w| w.workflow_id == workflow_id);
        let existed = existing_index.is_some();
        let mut merged = existing_index
            .map(|idx| self.workflows[idx].clone())
            .unwrap_or_default();
        let mut reading = incoming.clone();
        if reading.status.is_empty() {
            if !implied_status.is_empty() {
                reading.status = implied_status.to_string();
            } else if !existed {
                reading.status = "unknown".to_string();
            }
        }
        merged.merge_from(&reading);
        merged.workflow_id = workflow_id.clone();
        berry_protocol::sanitize_workflow_record(&mut merged);
        if reading.updated_at.is_none() && event.timestamp != 0 {
            merged.updated_at = Some(event.timestamp);
        }
        match existing_index {
            Some(idx) => self.workflows[idx] = merged,
            None => self.workflows.push(merged),
        }
        self.workflows.sort_by(|a, b| {
            a.started_at
                .unwrap_or(i64::MAX)
                .cmp(&b.started_at.unwrap_or(i64::MAX))
                .then_with(|| a.workflow_id.cmp(&b.workflow_id))
        });
        if self.workflows.len() > MAX_PROJECTED_THREADS {
            let excess = self.workflows.len() - MAX_PROJECTED_THREADS;
            self.workflows.drain(0..excess);
        }
        self.workflows
            .iter()
            .find(|w| w.workflow_id == workflow_id)
            .map(|w| w.status.clone())
            .unwrap_or_default()
    }

    // -- background helpers -------------------------------------------------

    fn sort_background(&mut self) {
        self.background.sort_by(|a, b| a.task_id.cmp(&b.task_id));
    }

    pub(crate) fn upsert_background(&mut self, incoming: BackgroundTaskRecord) {
        if let Some(existing) = self
            .background
            .iter_mut()
            .find(|t| t.task_id == incoming.task_id)
        {
            *existing = incoming;
        } else {
            self.background.push(incoming);
        }
    }

    pub(crate) fn apply_background(
        &mut self,
        event: &BerryEvent,
        incoming: &BackgroundTaskRecord,
        implied_status: Option<&str>,
    ) -> String {
        let task_id = incoming.task_id.clone();
        // A backgrounded tool call opens a placeholder under its call id; the
        // native task id takes over with `toolCallId` pointing back at it.
        if let Some(call_id) = incoming.tool_call_id.as_deref()
            && call_id != task_id
        {
            self.background.retain(|task| task.task_id != call_id);
        }
        let existing_index = self.background.iter().position(|t| t.task_id == task_id);
        let existed = existing_index.is_some();
        let mut merged = existing_index
            .map(|idx| self.background[idx].clone())
            .unwrap_or_default();
        let mut reading = incoming.clone();
        if reading.status.is_empty() {
            if let Some(status) = implied_status {
                reading.status = status.to_string();
            } else if !existed {
                reading.status = "unknown".to_string();
            }
        }
        merged.merge_from(&reading);
        merged.task_id = task_id;
        match event.payload.type_name() {
            "background.attention" => {
                merged.needs_user_action = Some(true);
            }
            "background.finished" => {
                if merged.settled_at.is_none() {
                    merged.settled_at = ts_opt(event.timestamp);
                }
                merged.needs_user_action = Some(false);
            }
            "background.updated"
                if incoming.needs_user_action != Some(true)
                    && matches!(merged.status.as_str(), "running" | "monitoring") =>
            {
                merged.needs_user_action = Some(false);
            }
            _ => {}
        }
        match existing_index {
            Some(idx) => self.background[idx] = merged,
            None => self.background.push(merged),
        }
        self.sort_background();
        if self.background.len() > MAX_PROJECTED_THREADS {
            let excess = self.background.len() - MAX_PROJECTED_THREADS;
            self.background.drain(0..excess);
        }
        self.background
            .iter()
            .find(|t| t.task_id == incoming.task_id)
            .map(|t| t.status.clone())
            .unwrap_or_default()
    }

    // -- subagent helpers ---------------------------------------------------

    pub(crate) fn apply_subagent(
        &mut self,
        incoming: &SubagentRecord,
        implied_status: &str,
    ) -> String {
        let agent_id = incoming.agent_id.clone();
        let existing_index = self.subagents.iter().position(|s| s.agent_id == agent_id);
        let mut merged = existing_index
            .map(|idx| self.subagents[idx].clone())
            .unwrap_or_default();
        merged.merge_from(incoming, implied_status);
        berry_protocol::sanitize_subagent_record(&mut merged);
        match existing_index {
            Some(idx) => self.subagents[idx] = merged,
            None => self.subagents.push(merged),
        }
        self.subagents.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));
        if self.subagents.len() > MAX_PROJECTED_THREADS {
            let excess = self.subagents.len() - MAX_PROJECTED_THREADS;
            self.subagents.drain(0..excess);
        }
        self.subagents
            .iter()
            .find(|s| s.agent_id == incoming.agent_id)
            .map(|s| s.status.clone())
            .unwrap_or_default()
    }

    // -- error folding (D-12) -----------------------------------------------

    fn same_error_fingerprint(a: &ErrorRecord, b: &ErrorRecord) -> bool {
        a.kind == b.kind && a.message == b.message && a.code == b.code
    }

    pub(crate) fn upsert_error_entry(&mut self, error: &ErrorRecord, event: &BerryEvent) {
        if !error.id.is_empty()
            && let Some(entry) = self.errors.iter_mut().find(|e| e.error.id == error.id)
        {
            entry.error = error.clone();
            entry.resolved = false;
            entry.timestamp = ts_opt(event.timestamp);
            entry.seq = event.seq;
            return;
        }
        if let Some(idx) = self
            .errors
            .iter()
            .rposition(|e| !e.resolved && Self::same_error_fingerprint(&e.error, error))
        {
            let entry = &mut self.errors[idx];
            entry.error = error.clone();
            entry.resolved = false;
            entry.timestamp = ts_opt(event.timestamp);
            entry.seq = event.seq;
            return;
        }
        self.errors.push(ErrorEntry {
            error: error.clone(),
            resolved: false,
            retry: None,
            timestamp: ts_opt(event.timestamp),
            seq: event.seq,
        });
        if self.errors.len() > MAX_PROJECTED_ERRORS {
            let excess = self.errors.len() - MAX_PROJECTED_ERRORS;
            let mut dropped = 0;
            let mut idx = 0;
            while dropped < excess && idx < self.errors.len() {
                if self.errors[idx].resolved {
                    self.errors.remove(idx);
                    dropped += 1;
                } else {
                    idx += 1;
                }
            }
            if dropped < excess {
                let remaining = excess - dropped;
                self.errors.drain(0..remaining);
            }
        }
    }

    /// Apply `error.retry` to the projection; returns `(error_id, orphaned)`
    /// where `orphaned` means no error entry was available to attach to (the
    /// client keeps that retry as `last_error_retry`).
    pub(crate) fn apply_error_retry(
        &mut self,
        event: &BerryEvent,
        error: Option<&ErrorRecord>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
        retry_after_ms: Option<i64>,
    ) -> (Option<String>, bool) {
        let mut error_id = error.map(|e| e.id.clone()).filter(|id| !id.is_empty());
        if let Some(err) = error {
            self.upsert_error_entry(err, event);
            if error_id.is_none() {
                error_id = self
                    .errors
                    .iter()
                    .rev()
                    .find(|e| !e.resolved)
                    .map(|e| e.error.id.clone())
                    .filter(|id| !id.is_empty());
            }
        }
        let info = ErrorRetryEntry {
            error_id: error_id.clone(),
            attempt,
            max_attempts,
            retry_after_ms,
            message: error.map(|e| e.message.clone()),
            timestamp: ts_opt(event.timestamp),
        };
        let target_index = match &error_id {
            Some(id) if !id.is_empty() => self.errors.iter().position(|e| e.error.id == *id),
            _ => self.errors.iter().rposition(|e| !e.resolved),
        };
        let Some(idx) = target_index else {
            return (error_id, true);
        };
        let entry = &mut self.errors[idx];
        if error.is_some() {
            if entry.error.attempt.is_none() {
                entry.error.attempt = attempt;
            }
            if entry.error.max_attempts.is_none() {
                entry.error.max_attempts = max_attempts;
            }
        }
        entry.retry = Some(info);
        if error_id.is_none() && !entry.error.id.is_empty() {
            error_id = Some(entry.error.id.clone());
        }
        (error_id, false)
    }

    // -- notice folding (D-12) ----------------------------------------------

    pub(crate) fn push_notice(&mut self, incoming: NoticeEntry) -> NoticeEntry {
        if let Some(existing) = self.notices.iter_mut().find(|n| {
            n.severity == incoming.severity
                && n.title == incoming.title
                && n.description == incoming.description
                && n.message == incoming.message
        }) {
            existing.id = incoming.id;
            existing.timestamp = incoming.timestamp;
            existing.turn_id = incoming.turn_id;
            existing.seq = incoming.seq;
            return existing.clone();
        }
        self.notices.push(incoming.clone());
        truncate_front(&mut self.notices, MAX_PROJECTED_NOTICES);
        incoming
    }

    // -- compaction helpers -------------------------------------------------

    pub(crate) fn compaction_slot(
        &mut self,
        compaction_id: Option<&str>,
        event: &BerryEvent,
    ) -> usize {
        let existing = match compaction_id {
            Some(cid) => self
                .compactions
                .iter()
                .position(|c| c.compaction_id.as_deref() == Some(cid)),
            None => self
                .compactions
                .iter()
                .rposition(|c| matches!(c.status.as_str(), "started" | "summary")),
        };
        match existing {
            Some(idx) => idx,
            None => {
                let id = compaction_id
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("compaction_{}", event.event_id));
                self.compactions.push(CompactionEntry {
                    id,
                    compaction_id: compaction_id.map(str::to_string),
                    status: "started".to_string(),
                    ..Default::default()
                });
                self.compactions.len() - 1
            }
        }
    }

    // -- tool helpers -------------------------------------------------------

    pub(crate) fn apply_tool(
        &mut self,
        record: &ToolCallRecord,
        implied: Option<ToolStatus>,
    ) -> ToolCallRecord {
        let call_id = record.call_id.clone();
        let existing_index = self.tools.iter().position(|t| t.call_id == call_id);
        let merged = merge_tool_record(
            self.tools.iter().find(|t| t.call_id == call_id),
            record,
            implied,
        );
        match existing_index {
            Some(idx) => self.tools[idx] = merged.clone(),
            None => self.tools.push(merged.clone()),
        }
        if self.tools.len() > MAX_PROJECTED_THREADS {
            let excess = self.tools.len() - MAX_PROJECTED_THREADS;
            self.tools.drain(0..excess);
        }
        merged
    }

    // -- prompt helpers -----------------------------------------------------

    fn prompt_key_for(
        &self,
        client_message_id: Option<&str>,
        local_id: Option<&str>,
    ) -> Option<String> {
        for prompt in &self.prompts {
            if let Some(cid) = client_message_id.filter(|s| !s.is_empty())
                && (prompt.client_message_id.as_deref() == Some(cid)
                    || prompt.local_id.as_deref() == Some(cid))
            {
                return Some(prompt.key.clone());
            }
            if let Some(lid) = local_id.filter(|s| !s.is_empty())
                && (prompt.local_id.as_deref() == Some(lid)
                    || prompt.client_message_id.as_deref() == Some(lid))
            {
                return Some(prompt.key.clone());
            }
        }
        client_message_id
            .filter(|s| !s.is_empty())
            .or(local_id.filter(|s| !s.is_empty()))
            .map(str::to_string)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn upsert_prompt(
        &mut self,
        event: &BerryEvent,
        client_message_id: Option<&str>,
        local_id: Option<&str>,
        status: PromptStatus,
        text: Option<&str>,
        reason: Option<&str>,
        verdict: Option<&str>,
    ) -> Option<String> {
        let key = self.prompt_key_for(client_message_id, local_id)?;
        let existing_index = self.prompts.iter().position(|p| p.key == key);
        let idx = match existing_index {
            Some(idx) => idx,
            None => {
                self.prompts.push(PromptEntry {
                    key: key.clone(),
                    client_message_id: client_message_id.map(str::to_string),
                    local_id: local_id.map(str::to_string),
                    text: text.map(str::to_string),
                    status,
                    reason: reason.map(str::to_string),
                    verdict: verdict.map(str::to_string),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                self.prompts.len() - 1
            }
        };
        if existing_index.is_some() {
            let entry = &mut self.prompts[idx];
            if entry.client_message_id.is_none() {
                entry.client_message_id = client_message_id.map(str::to_string);
            }
            if entry.local_id.is_none() {
                entry.local_id = local_id.map(str::to_string);
            }
            if let Some(text) = text {
                entry.text = Some(text.to_string());
            }
            if let Some(reason) = reason {
                entry.reason = Some(reason.to_string());
            }
            if let Some(verdict) = verdict {
                entry.verdict = Some(verdict.to_string());
            }
            entry.status = status;
            entry.timestamp = ts_opt(event.timestamp);
            entry.seq = event.seq;
        }
        self.prompts.sort_by(|a, b| a.key.cmp(&b.key));
        Some(key)
    }

    // -- scheduled tasks (status facet) -------------------------------------

    pub(crate) fn apply_tasks_changed(&mut self, task_id: Option<&str>, reason: Option<&str>) {
        let Some(task_id) = task_id else {
            return;
        };
        if reason == Some("deleted") {
            self.scheduled_tasks.remove(task_id);
        } else {
            let entry = self
                .scheduled_tasks
                .entry(task_id.to_string())
                .or_insert_with(|| ScheduledTaskView {
                    task_id: task_id.to_string(),
                    ..Default::default()
                });
            if let Some(reason) = reason
                && matches!(
                    reason,
                    "active" | "paused" | "completed" | "cancelled" | "failed" | "stopped"
                )
            {
                entry.status = Some(reason.to_string());
            }
        }
    }
}
