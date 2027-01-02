//! Pure `SessionStatus` derivation (`W5-6`).
//!
//! Aggregated session status is derived from the typed event log; it is not
//! a new persisted event. Hub, Store, Client-Core and Wasm all consume this
//! state machine so the top status summary, the session list spinner/tooltip
//! and the detail panel share one set of counts and rules.

use std::collections::BTreeMap;

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, GoalRecord, GoalStatus, NoticeRecord,
    PermissionRequestRecord, PlanRecord, PromptWaitView, QuestionRecord, ScheduledTaskView,
    SessionActivityItem, SessionStatus, SessionStatusSummary, StatusLineSegment, SubagentRecord,
    TurnStatusView, UsageRecord, WaitingView, WorkflowRecord, notice_codes::Severity,
};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::notice::NoticeState;
use crate::turn::{TurnLifecycle, TurnOutcome, TurnPhase};

/// Background kinds that count toward the generic "background tasks running"
/// number. `subagent` and `workflow` items are counted in their own buckets
/// and mirrored background records are deduplicated.
const GENERAL_BACKGROUND_KINDS: &[&str] = &["command", "monitor", "background_task", "heartbeat"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionStatusState {
    pub session_id: Option<String>,
    pub epoch: Option<i64>,
    pub turn: TurnLifecycle,
    pub background: BTreeMap<String, BackgroundTaskRecord>,
    pub subagents: BTreeMap<String, SubagentRecord>,
    pub workflows: BTreeMap<String, WorkflowRecord>,
    pub goal: Option<GoalRecord>,
    pub plan: Option<PlanRecord>,
    pub permissions: BTreeMap<String, PermissionRequestRecord>,
    pub questions: BTreeMap<String, QuestionRecord>,
    pub prompt_wait: Option<PromptWaitView>,
    pub usage: Option<UsageRecord>,
    pub notices: NoticeState,
    pub active_notices: BTreeMap<String, NoticeRecord>,
    pub scheduled_tasks: BTreeMap<String, ScheduledTaskView>,
    pub last_visible_progress_at: Option<i64>,
    pub updated_at: i64,
}

impl SessionStatusState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reset(&mut self) {
        let session_id = self.session_id.clone();
        let epoch = self.epoch;
        *self = Self {
            session_id,
            epoch,
            ..Default::default()
        };
    }

    /// Fold one authoritative event into the status state. Pure and
    /// deterministic: pass the hub event (its timestamp is used for `at`/
    /// retention fields).
    pub fn apply_event(&mut self, event: &BerryEvent) {
        if self.session_id.is_none() {
            self.session_id = Some(event.session_id.clone());
        }
        if let Some(epoch) = event.epoch {
            if let Some(current) = self.epoch {
                if epoch < current {
                    // Stale event from an older epoch must not regress state.
                    return;
                }
                if epoch > current {
                    self.reset();
                    self.session_id = Some(event.session_id.clone());
                }
            }
            self.epoch = Some(epoch);
        }

        // Turn lifecycle (phase/terminal fencing) is shared with the kernel.
        self.turn = self.turn.clone().apply_event(
            event.turn_id.as_deref(),
            &event.payload,
            event.timestamp,
        );
        if is_visible_progress(&event.payload) {
            self.last_visible_progress_at = Some(
                self.last_visible_progress_at
                    .unwrap_or(event.timestamp)
                    .max(event.timestamp),
            );
        }

        use BerryEventPayload as P;
        match &event.payload {
            P::BackgroundStarted { task }
            | P::BackgroundUpdated { task }
            | P::BackgroundFinished { task }
            | P::BackgroundAttention { task } => {
                self.apply_background(task, event);
            }
            P::BackgroundSnapshot { tasks } => {
                self.background.clear();
                for task in tasks {
                    self.background.insert(task.task_id.clone(), task.clone());
                }
            }
            P::BackgroundLost { task_id, reason } => {
                // `promoted` is an internal placeholder hand-off (the native
                // job id replaced the tool-call placeholder): no lost state
                // and no notification. Other reasons mark the task lost for
                // the status panel instead of silently deleting it.
                let promoted = reason
                    .as_deref()
                    .is_some_and(|reason| reason.starts_with("promoted"));
                if promoted {
                    self.background.remove(task_id);
                } else if let Some(task) = self.background.get_mut(task_id) {
                    task.status = "lost".into();
                    task.settled_at = Some(event.timestamp);
                    task.needs_user_action = Some(false);
                }
            }
            P::SubagentStarted { subagent } => {
                self.apply_subagent(subagent, Some("running"));
            }
            P::SubagentUpdated { subagent } => {
                self.apply_subagent(subagent, None);
            }
            P::SubagentCompleted { subagent } => {
                self.apply_subagent(subagent, Some("completed"));
            }
            P::SubagentFailed { subagent } => {
                self.apply_subagent(subagent, Some("failed"));
            }
            P::SubagentCancelled { subagent } => {
                self.apply_subagent(subagent, Some("cancelled"));
            }
            P::WorkflowStarted { workflow } => {
                self.apply_workflow(workflow, Some("running"));
            }
            P::WorkflowUpdated { workflow } => {
                self.apply_workflow(workflow, None);
            }
            P::WorkflowBackgrounded { workflow } => {
                self.apply_workflow(workflow, Some("backgrounded"));
            }
            P::WorkflowCompleted { workflow } => {
                self.apply_workflow(workflow, Some("completed"));
            }
            P::WorkflowFailed { workflow } => {
                self.apply_workflow(workflow, Some("failed"));
            }
            P::WorkflowCancelled { workflow } => {
                self.apply_workflow(workflow, Some("cancelled"));
            }
            P::WorkflowRemoved { workflow_id } => {
                self.workflows.remove(workflow_id);
            }
            P::GoalUpdated { goal } => {
                let mut merged = self.goal.clone().unwrap_or_default();
                merged.merge_from(goal);
                self.goal = Some(merged);
            }
            P::GoalCleared { goal_id, .. } => {
                if goal_id
                    .as_deref()
                    .is_none_or(|id| self.goal.as_ref().is_some_and(|g| g.goal_id == id))
                {
                    self.goal = None;
                }
            }
            P::PlanUpdated { plan } => {
                self.plan = Some(plan.clone());
            }
            P::PlanRemoved { plan_id } => {
                if self.plan.as_ref().is_some_and(|p| p.plan_id == *plan_id) {
                    self.plan = None;
                }
            }
            P::PermissionRequested { request } => {
                self.permissions
                    .insert(request.request_id.clone(), request.clone());
            }
            P::PermissionResolved { request_id, .. }
            | P::PermissionCancelled { request_id, .. } => {
                self.permissions.remove(request_id);
            }
            P::QuestionRequested { question } => {
                self.questions
                    .insert(question.request_id.clone(), question.clone());
            }
            P::QuestionResolved { request_id, .. } | P::QuestionCancelled { request_id, .. } => {
                self.questions.remove(request_id);
            }
            P::PromptWaitChanged {
                session_id,
                waiting,
                reason,
                since,
                turn_started_at,
                last_progress_at,
                attempts,
                machine_busy,
                machine_capacity,
            } => {
                let is_waiting = waiting.unwrap_or(false);
                self.prompt_wait = Some(PromptWaitView {
                    waiting: is_waiting,
                    reason: *reason,
                    // The hub states when the oldest queued prompt arrived;
                    // older events carried no `since`, so they fall back to
                    // the event timestamp (bounded by the log's own clock).
                    since: since.or_else(|| is_waiting.then_some(event.timestamp)),
                    turn_started_at: *turn_started_at,
                    last_progress_at: *last_progress_at,
                    attempts: *attempts,
                    machine_busy: *machine_busy,
                    machine_capacity: *machine_capacity,
                    session_id: session_id
                        .clone()
                        .or_else(|| Some(event.session_id.clone())),
                });
            }
            P::UsageUpdated { usage } => {
                let mut merged = self.usage.clone().unwrap_or_default();
                merged.merge_update(usage);
                self.usage = Some(merged);
            }
            P::SessionTasksChanged {
                task_id: Some(id),
                reason,
                ..
            } => {
                if reason.as_deref() == Some("deleted") {
                    self.scheduled_tasks.remove(id);
                } else {
                    let entry = self.scheduled_tasks.entry(id.clone()).or_insert_with(|| {
                        ScheduledTaskView {
                            task_id: id.clone(),
                            ..Default::default()
                        }
                    });
                    if let Some(reason) = reason.as_deref()
                        && matches!(
                            reason,
                            "active" | "paused" | "completed" | "cancelled" | "failed" | "stopped"
                        )
                    {
                        entry.status = Some(reason.to_string());
                    }
                }
            }
            // Direct notice events are classified by the notice registry;
            // status changes above are the canonical source for state.
            _ => {}
        }
        // Derive NoticeRecords alongside status; active notices feed the
        // summary line and inline status without a second event source.
        for record in self.notices.apply_event(event) {
            if record.is_active() {
                self.active_notices.insert(record.notice_id.clone(), record);
            } else {
                self.active_notices.remove(&record.notice_id);
            }
        }
        self.updated_at = self.updated_at.max(event.timestamp);
    }

    pub fn apply_events(&mut self, events: &[BerryEvent]) {
        for event in events {
            self.apply_event(event);
        }
    }

    fn apply_background(&mut self, incoming: &BackgroundTaskRecord, event: &BerryEvent) {
        let task_id = incoming.task_id.clone();
        let existed = self.background.contains_key(&task_id);
        let mut merged = self.background.get(&task_id).cloned().unwrap_or_default();
        let mut reading = incoming.clone();
        if reading.status.is_empty() {
            reading.status = match event.payload.type_name() {
                "background.finished" => {
                    if reading.exit_code.is_some_and(|code| code != 0) {
                        "failed".to_string()
                    } else {
                        "completed".to_string()
                    }
                }
                "background.attention" => "waiting".to_string(),
                "background.updated" if existed => merged.status.clone(),
                _ => "running".to_string(),
            };
        }
        merged.merge_from(&reading);
        merged.task_id = task_id.clone();
        match event.payload.type_name() {
            "background.attention" => {
                if merged.needs_user_action.is_none() {
                    merged.needs_user_action = Some(true);
                }
            }
            "background.finished" => {
                if merged.settled_at.is_none() {
                    merged.settled_at = Some(event.timestamp);
                }
                // A finished task never remains "needs user action".
                merged.needs_user_action = Some(false);
            }
            "background.updated"
                // A later active update resolves an earlier attention flag
                // unless the update explicitly keeps it.
                if incoming.needs_user_action != Some(true)
                    && matches!(merged.status.as_str(), "running" | "monitoring")
                => {
                    merged.needs_user_action = Some(false);
                }
            _ => {}
        }
        self.background.insert(task_id, merged);
    }

    fn apply_subagent(&mut self, incoming: &SubagentRecord, implied: Option<&str>) {
        let id = incoming.agent_id.clone();
        let mut merged = self.subagents.get(&id).cloned().unwrap_or_default();
        merged.merge_from(incoming, implied.unwrap_or(""));
        merged.agent_id = id.clone();
        self.subagents.insert(id, merged);
    }

    fn apply_workflow(&mut self, incoming: &WorkflowRecord, implied: Option<&str>) {
        let id = incoming.workflow_id.clone();
        let mut merged = self.workflows.get(&id).cloned().unwrap_or_default();
        merged.merge_from(incoming);
        merged.workflow_id = id.clone();
        if let Some(status) = implied {
            if !status.is_empty() {
                merged.status = status.to_string();
            }
        } else if merged.status.is_empty() {
            merged.status = "running".to_string();
        }
        if matches!(merged.status.as_str(), "completed" | "failed" | "cancelled")
            && merged.completed_at.is_none()
        {
            merged.completed_at = incoming.completed_at;
        }
        self.workflows.insert(id, merged);
    }

    /// Snapshot the current derived status.
    pub fn snapshot(&self) -> SessionStatus {
        let mut background: Vec<BackgroundTaskRecord> = self.background.values().cloned().collect();
        background.sort_by(|a, b| a.task_id.cmp(&b.task_id));
        let mut subagents: Vec<SubagentRecord> = self.subagents.values().cloned().collect();
        subagents.sort_by(|a, b| a.agent_id.cmp(&b.agent_id));
        let mut workflows: Vec<WorkflowRecord> = self
            .workflows
            .values()
            .map(|workflow| normalize_workflow_view(workflow, &subagents))
            .collect();
        workflows.sort_by(|a, b| a.workflow_id.cmp(&b.workflow_id));

        let mut background_running = 0u32;
        let mut background_waiting = 0u32;
        let mut items: Vec<SessionActivityItem> = Vec::new();

        for task in &background {
            if is_mirrored_background(task, &subagents, &workflows) {
                continue;
            }
            let phase = background_phase(task);
            if is_general_background(task) {
                match phase {
                    "active" => background_running += 1,
                    "waiting" => background_waiting += 1,
                    _ => {}
                }
            }
            items.push(activity_item_from_background(task, phase));
        }
        let mut subagents_running = 0u32;
        let mut subagents_waiting = 0u32;
        for subagent in &subagents {
            let phase = subagent_phase(subagent);
            match phase {
                "active" => subagents_running += 1,
                "waiting" => subagents_waiting += 1,
                _ => {}
            }
            items.push(activity_item_from_subagent(subagent, phase));
        }
        let mut workflows_running = 0u32;
        for workflow in &workflows {
            let phase = workflow_phase(workflow);
            if phase == "active" {
                workflows_running += 1;
            }
            items.push(activity_item_from_workflow(workflow, phase));
        }

        let permissions: Vec<PermissionRequestRecord> =
            self.permissions.values().cloned().collect();
        let questions: Vec<QuestionRecord> = self.questions.values().cloned().collect();
        let prompt_wait = self
            .prompt_wait
            .clone()
            .filter(|wait| wait.waiting || wait.reason.is_some());

        let turn = turn_view(&self.turn, &self.last_visible_progress_at);
        let phase = turn.as_ref().and_then(|turn| turn.phase.clone());
        let foreground_running = matches!(self.turn, TurnLifecycle::Running { .. })
            && phase.as_deref() != Some("background_working");
        let any_background_waiting = background_waiting > 0
            || background.iter().any(|task| {
                !is_mirrored_background(task, &subagents, &workflows)
                    && background_phase(task) == "waiting"
            });
        let awaiting_human = !permissions.is_empty()
            || !questions.is_empty()
            || prompt_wait.as_ref().is_some_and(|wait| wait.waiting)
            || any_background_waiting;
        let any_background_live = background_running > 0
            || subagents_running > 0
            || workflows_running > 0
            || background
                .iter()
                .filter(|task| !is_mirrored_background(task, &subagents, &workflows))
                .any(|task| background_phase(task) == "active");
        let activity = if awaiting_human {
            "awaiting_human"
        } else if foreground_running {
            "foreground"
        } else if any_background_live {
            "background"
        } else {
            "idle"
        };

        let goal_active = self
            .goal
            .as_ref()
            .is_some_and(|goal| goal.status == GoalStatus::Active);
        let goal_progress = self.goal.as_ref().and_then(goal_progress);
        let (tasks_completed, tasks_total) = plan_progress(self.plan.as_ref());
        let context_percent = context_percent(self.usage.as_ref());
        let active_notices: Vec<NoticeRecord> = self
            .active_notices
            .values()
            .filter(|notice| notice.is_active())
            .cloned()
            .collect();
        let active_notice_severity = active_notices.iter().map(|notice| notice.severity).max();
        let scheduled_tasks: Vec<ScheduledTaskView> =
            self.scheduled_tasks.values().cloned().collect();
        let scheduled_active = scheduled_tasks
            .iter()
            .filter(|task| {
                !matches!(
                    task.status.as_deref(),
                    Some("completed" | "cancelled" | "failed" | "paused" | "stopped")
                )
            })
            .count() as u32;

        let summary = SessionStatusSummary {
            activity: activity.to_string(),
            phase: phase.clone(),
            foreground_running,
            background_running,
            background_waiting,
            subagents_running,
            subagents_waiting,
            workflows_running,
            permissions_pending: permissions.len() as u32,
            questions_pending: questions.len() as u32,
            goal_active,
            goal_progress: goal_progress.clone(),
            tasks_completed,
            tasks_total,
            scheduled_active,
            context_percent,
            active_notice_severity,
            line: Vec::new(),
        };
        let summary = SessionStatusSummary {
            line: build_status_line(
                &summary,
                prompt_wait.as_ref(),
                active_notices.first().map(|notice| notice.code.as_str()),
            ),
            ..summary
        };

        SessionStatus {
            summary,
            turn,
            goal: self.goal.clone(),
            plan: self.plan.clone(),
            items,
            background,
            subagents,
            workflows,
            waiting: WaitingView {
                permissions,
                questions,
                prompt_wait,
            },
            active_notices,
            scheduled_tasks,
            updated_at: self.updated_at,
        }
    }
}

fn build_status_line(
    summary: &SessionStatusSummary,
    prompt_wait: Option<&PromptWaitView>,
    active_notice_code: Option<&str>,
) -> Vec<StatusLineSegment> {
    let mut line = Vec::new();
    let activity = summary.activity.as_str();
    line.push(StatusLineSegment {
        kind: "activity".into(),
        params: Some(json!({ "activity": activity })),
        ..Default::default()
    });
    if let Some(phase) = summary.phase.as_deref()
        && (activity != "awaiting_human"
            || phase != "awaiting_approval" && phase != "awaiting_answer")
    {
        line.push(StatusLineSegment {
            kind: "phase".into(),
            params: Some(json!({ "phase": phase })),
            ..Default::default()
        });
    }
    if let Some(progress) = &summary.goal_progress {
        line.push(StatusLineSegment {
            kind: "goal".into(),
            count: u32::try_from(progress.current.max(0)).ok(),
            total: u32::try_from(progress.total.max(0)).ok(),
            params: Some(json!({ "unit": progress.unit })),
            ..Default::default()
        });
    } else if summary.goal_active {
        line.push(StatusLineSegment {
            kind: "goal".into(),
            code: Some("active".into()),
            ..Default::default()
        });
    }
    if summary.tasks_total > 0 {
        line.push(StatusLineSegment {
            kind: "tasks".into(),
            count: Some(summary.tasks_completed),
            total: Some(summary.tasks_total),
            ..Default::default()
        });
    }
    if summary.background_running > 0 {
        line.push(StatusLineSegment {
            kind: "background".into(),
            count: Some(summary.background_running),
            code: Some("running".into()),
            ..Default::default()
        });
    }
    if summary.background_waiting > 0 {
        line.push(StatusLineSegment {
            kind: "background".into(),
            count: Some(summary.background_waiting),
            code: Some("waiting".into()),
            severity: Some(Severity::Warning),
            ..Default::default()
        });
    }
    if summary.subagents_running > 0 {
        line.push(StatusLineSegment {
            kind: "subagent".into(),
            count: Some(summary.subagents_running),
            code: Some("running".into()),
            ..Default::default()
        });
    }
    if summary.subagents_waiting > 0 {
        line.push(StatusLineSegment {
            kind: "subagent".into(),
            count: Some(summary.subagents_waiting),
            code: Some("waiting".into()),
            ..Default::default()
        });
    }
    if summary.workflows_running > 0 {
        line.push(StatusLineSegment {
            kind: "workflow".into(),
            count: Some(summary.workflows_running),
            code: Some("running".into()),
            ..Default::default()
        });
    }
    if summary.permissions_pending > 0 {
        line.push(StatusLineSegment {
            kind: "wait".into(),
            count: Some(summary.permissions_pending),
            code: Some("permission".into()),
            severity: Some(Severity::Warning),
            ..Default::default()
        });
    }
    if summary.questions_pending > 0 {
        line.push(StatusLineSegment {
            kind: "wait".into(),
            count: Some(summary.questions_pending),
            code: Some("question".into()),
            severity: Some(Severity::Warning),
            ..Default::default()
        });
    }
    if let Some(wait) = prompt_wait
        && wait.waiting
    {
        line.push(StatusLineSegment {
            kind: "wait".into(),
            count: Some(1),
            code: Some("prompt".into()),
            params: Some(json!({ "reason": wait.reason })),
            ..Default::default()
        });
    }
    if let Some(percent) = summary.context_percent {
        let severity = if percent >= 100 {
            Some(Severity::Critical)
        } else if percent >= 95 {
            Some(Severity::Error)
        } else if percent >= 80 {
            Some(Severity::Warning)
        } else {
            None
        };
        line.push(StatusLineSegment {
            kind: "context".into(),
            count: Some(percent),
            severity,
            ..Default::default()
        });
    }
    if let Some(severity) = summary.active_notice_severity {
        line.push(StatusLineSegment {
            kind: "notice".into(),
            severity: Some(severity),
            code: active_notice_code.map(str::to_string),
            ..Default::default()
        });
    }
    line
}

pub(crate) fn is_visible_progress(payload: &BerryEventPayload) -> bool {
    use BerryEventPayload as P;
    matches!(
        payload,
        P::TurnStarted { .. }
            | P::MessageDelta { .. }
            | P::MessageSettled { .. }
            | P::ToolStarted { .. }
            | P::ToolOutput { .. }
            | P::ToolDiff { .. }
            | P::ToolCompleted { .. }
            | P::ToolCancelled { .. }
            | P::PlanUpdated { .. }
            | P::GoalUpdated { .. }
            | P::PermissionRequested { .. }
            | P::QuestionRequested { .. }
            | P::SubagentStarted { .. }
            | P::SubagentUpdated { .. }
            | P::SubagentCompleted { .. }
            | P::WorkflowStarted { .. }
            | P::WorkflowUpdated { .. }
            | P::WorkflowCompleted { .. }
            | P::CompactionCompleted { .. }
            | P::ErrorOccurred { .. }
    )
}

fn turn_view(turn: &TurnLifecycle, last_progress: &Option<i64>) -> Option<TurnStatusView> {
    match turn {
        TurnLifecycle::Idle => None,
        TurnLifecycle::Queued {
            prompt_id: _,
            queued_at_ms,
        } => Some(TurnStatusView {
            turn_id: None,
            state: "queued".into(),
            phase: None,
            started_at: Some(*queued_at_ms),
            last_visible_progress_at: None,
            outcome: None,
            error_id: None,
            error_kind: None,
        }),
        TurnLifecycle::Dispatched {
            turn_id,
            dispatched_at_ms,
            ..
        } => Some(TurnStatusView {
            turn_id: Some(turn_id.clone()),
            state: "dispatched".into(),
            phase: None,
            started_at: Some(*dispatched_at_ms),
            last_visible_progress_at: None,
            outcome: None,
            error_id: None,
            error_kind: None,
        }),
        TurnLifecycle::Running {
            turn_id,
            phase,
            started_at_ms,
            last_visible_progress_ms,
        } => Some(TurnStatusView {
            turn_id: Some(turn_id.clone()),
            state: "running".into(),
            phase: Some(phase_name(*phase).into()),
            started_at: Some(*started_at_ms),
            last_visible_progress_at: Some(
                last_progress
                    .unwrap_or(*last_visible_progress_ms)
                    .max(*last_visible_progress_ms),
            ),
            outcome: None,
            error_id: None,
            error_kind: None,
        }),
        TurnLifecycle::Terminal {
            turn_id,
            outcome,
            ended_at_ms: _,
        } => Some(TurnStatusView {
            turn_id: Some(turn_id.clone()),
            state: "terminal".into(),
            phase: None,
            started_at: None,
            last_visible_progress_at: *last_progress,
            outcome: Some(match outcome {
                TurnOutcome::Completed => "completed".into(),
                TurnOutcome::Failed { .. } => "failed".into(),
                TurnOutcome::Cancelled => "cancelled".into(),
                TurnOutcome::Interrupted => "interrupted".into(),
                TurnOutcome::Rejected => "rejected".into(),
            }),
            error_id: None,
            error_kind: None,
        }),
    }
    .map(|mut view| {
        if let TurnLifecycle::Terminal { outcome, .. } = turn
            && let TurnOutcome::Failed { code } = outcome
        {
            view.error_kind = code.clone();
        }
        view
    })
}

fn phase_name(phase: TurnPhase) -> &'static str {
    match phase {
        TurnPhase::Thinking => "thinking",
        TurnPhase::GeneratingText => "generating_text",
        TurnPhase::ToolRunning => "tool_running",
        TurnPhase::AwaitingApproval => "awaiting_approval",
        TurnPhase::AwaitingAnswer => "awaiting_answer",
        TurnPhase::Retrying => "retrying",
        TurnPhase::Compacting => "compacting",
        TurnPhase::BackgroundWorking => "background_working",
    }
}

fn is_general_background(task: &BackgroundTaskRecord) -> bool {
    GENERAL_BACKGROUND_KINDS.contains(&task.kind.as_str())
        || task.kind.is_empty()
        || task.kind == "unknown"
}

/// A background record that mirrors a typed subagent/workflow record is not
/// counted or listed as a separate background task.
pub fn is_mirrored_background(
    task: &BackgroundTaskRecord,
    subagents: &[SubagentRecord],
    workflows: &[WorkflowRecord],
) -> bool {
    if task.kind == "subagent" {
        return subagents.iter().any(|subagent| {
            subagent.agent_id == task.task_id
                || subagent.tool_call_id.as_deref() == Some(task.task_id.as_str())
                || task.tool_call_id.as_deref() == Some(subagent.agent_id.as_str())
                || subagent.native_task_ref.as_deref() == Some(task.task_id.as_str())
        });
    }
    if task.kind == "workflow" {
        return workflows.iter().any(|workflow| {
            workflow.workflow_id == task.task_id
                || workflow.job_id.as_deref() == Some(task.task_id.as_str())
                || workflow.job_id.as_deref() == task.tool_call_id.as_deref()
        });
    }
    false
}

pub fn background_phase(task: &BackgroundTaskRecord) -> &'static str {
    if matches!(
        task.status.as_str(),
        "completed" | "failed" | "cancelled" | "lost"
    ) || task.settled_at.is_some()
    {
        return "terminal";
    }
    if task.needs_user_action == Some(true)
        || matches!(task.status.as_str(), "waiting" | "blocked" | "unknown" | "")
    {
        return "waiting";
    }
    if matches!(task.status.as_str(), "running" | "monitoring") {
        return "active";
    }
    "waiting"
}

fn subagent_phase(subagent: &SubagentRecord) -> &'static str {
    match subagent.status.as_str() {
        "completed" | "failed" | "cancelled" | "lost" | "error" | "interrupted" => "terminal",
        "waiting" | "blocked" | "needs_user_action" | "awaiting" => "waiting",
        _ => "active",
    }
}

fn workflow_phase(workflow: &WorkflowRecord) -> &'static str {
    match workflow.status.as_str() {
        "completed" | "failed" | "cancelled" | "removed" => "terminal",
        "waiting" | "paused" => "waiting",
        _ => "active",
    }
}

/// A backgrounded workflow is represented by its job id, which is also the
/// agent id of the subagent that cancelled/completed the job. When the
/// terminal subagent event arrives without a matching terminal workflow
/// event (older sessions and cancelled jobs), keep the workflow view
/// terminal instead of counting it as running forever.
fn normalize_workflow_view(
    workflow: &WorkflowRecord,
    subagents: &[SubagentRecord],
) -> WorkflowRecord {
    if workflow.status != "backgrounded" {
        return workflow.clone();
    }
    let Some(job_id) = workflow.job_id.as_deref() else {
        return workflow.clone();
    };
    let linked = subagents.iter().find(|subagent| {
        subagent.agent_id == job_id
            || subagent.tool_call_id.as_deref() == Some(job_id)
            || subagent.native_task_ref.as_deref() == Some(job_id)
            || subagent.child_thread_id.as_deref() == Some(job_id)
            || subagent
                .tool_call_id
                .as_deref()
                .is_some_and(|call| workflow.workflow_id == format!("wf-{call}"))
    });
    let Some(subagent) = linked else {
        return workflow.clone();
    };
    let terminal_status = match subagent.status.as_str() {
        "completed" => "completed",
        "cancelled" => "cancelled",
        "failed" | "error" | "lost" | "interrupted" => "failed",
        _ => return workflow.clone(),
    };
    let mut normalized = workflow.clone();
    normalized.status = terminal_status.to_string();
    if normalized.completed_at.is_none() {
        normalized.completed_at = subagent.completed_at;
    }
    normalized
}

fn activity_item_from_background(task: &BackgroundTaskRecord, phase: &str) -> SessionActivityItem {
    let title = task
        .label
        .clone()
        .or_else(|| task.description.clone())
        .or_else(|| task.command.clone())
        .unwrap_or_else(|| task.task_id.clone());
    SessionActivityItem {
        id: task.task_id.clone(),
        kind: task.kind.clone(),
        title,
        command: task.command.clone(),
        cwd: task.cwd.clone(),
        status: task.status.clone(),
        phase: phase.to_string(),
        awaited: task.awaited.unwrap_or(false),
        needs_user_action: task.needs_user_action.unwrap_or(false)
            || matches!(task.status.as_str(), "waiting" | "blocked"),
        started_at: task.started_at,
        settled_at: task.settled_at,
        exit_code: task.exit_code,
        output_path: task.output_path.clone(),
        progress: task.progress.clone(),
        model: None,
        tokens: task.tokens,
        provenance: task.provenance.clone(),
    }
}

fn activity_item_from_subagent(subagent: &SubagentRecord, phase: &str) -> SessionActivityItem {
    let title = subagent
        .title
        .clone()
        .or_else(|| subagent.name.clone())
        .or_else(|| subagent.agent_type.clone())
        .unwrap_or_else(|| subagent.agent_id.clone());
    SessionActivityItem {
        id: subagent.agent_id.clone(),
        kind: "subagent".into(),
        title,
        command: None,
        cwd: None,
        status: subagent.status.clone(),
        phase: phase.to_string(),
        awaited: true,
        needs_user_action: false,
        started_at: subagent.started_at,
        settled_at: subagent.completed_at,
        exit_code: None,
        output_path: None,
        progress: subagent
            .progress
            .clone()
            .map(|text| json!({ "message": text })),
        model: subagent.model.clone(),
        tokens: subagent.tokens,
        provenance: subagent.provenance.clone(),
    }
}

fn activity_item_from_workflow(workflow: &WorkflowRecord, phase: &str) -> SessionActivityItem {
    let title = workflow
        .name
        .clone()
        .or_else(|| workflow.description.clone())
        .unwrap_or_else(|| workflow.workflow_id.clone());
    SessionActivityItem {
        id: workflow.workflow_id.clone(),
        kind: "workflow".into(),
        title,
        command: None,
        cwd: None,
        status: workflow.status.clone(),
        phase: phase.to_string(),
        awaited: true,
        needs_user_action: false,
        started_at: workflow.started_at,
        settled_at: workflow.completed_at,
        exit_code: None,
        output_path: workflow.script_path.clone(),
        progress: None,
        model: None,
        tokens: None,
        provenance: workflow.provenance.clone(),
    }
}

fn goal_progress(goal: &GoalRecord) -> Option<berry_protocol::GoalProgress> {
    if !matches!(goal.status, GoalStatus::Active) {
        return None;
    }
    if let (Some(current), Some(total)) = (goal.rounds_started, goal.max_rounds)
        && total > 0
    {
        return Some(berry_protocol::GoalProgress {
            current: current.clamp(0, total),
            total,
            unit: "rounds".into(),
        });
    }
    None
}

fn plan_progress(plan: Option<&PlanRecord>) -> (u32, u32) {
    let Some(entries) = plan.and_then(|plan| plan.entries.as_ref()) else {
        return (0, 0);
    };
    let total = entries.len() as u32;
    let completed = entries
        .iter()
        .filter(|entry| entry.status.as_deref() == Some("completed"))
        .count() as u32;
    (completed, total)
}

fn context_percent(usage: Option<&UsageRecord>) -> Option<u32> {
    let usage = usage?;
    let tokens = usage.context_tokens?;
    let window = usage.context_window?;
    if tokens <= 0 || window <= 0 {
        return None;
    }
    let percent = ((tokens as f64 / window as f64) * 100.0).round();
    Some(percent.clamp(0.0, 999.0) as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{Channel, NoticeFamily, NoticeLifecycle, NoticeRecord, NoticeTopic};

    fn ev(payload: BerryEventPayload, ts: i64) -> BerryEvent {
        let mut event = BerryEvent::new("e", "s1", Channel::State, payload);
        event.timestamp = ts;
        event
    }

    fn bg(id: &str, kind: &str, status: &str) -> BackgroundTaskRecord {
        BackgroundTaskRecord {
            task_id: id.into(),
            kind: kind.into(),
            status: status.into(),
            awaited: Some(false),
            needs_user_action: Some(false),
            started_at: Some(1),
            ..Default::default()
        }
    }

    fn subagent(id: &str, status: &str) -> SubagentRecord {
        SubagentRecord {
            agent_id: id.into(),
            title: Some(id.into()),
            status: status.into(),
            ..Default::default()
        }
    }

    #[test]
    fn running_background_tasks_are_counted_and_waiting_is_separate() {
        let mut state = SessionStatusState::new();
        state.apply_event(&ev(
            BerryEventPayload::BackgroundStarted {
                task: bg("t1", "command", "running"),
            },
            10,
        ));
        state.apply_event(&ev(
            BerryEventPayload::BackgroundStarted {
                task: bg("t2", "command", "running"),
            },
            11,
        ));
        let mut waiting = bg("t3", "monitor", "running");
        waiting.needs_user_action = Some(true);
        state.apply_event(&ev(
            BerryEventPayload::BackgroundAttention { task: waiting },
            12,
        ));
        let status = state.snapshot();
        assert_eq!(status.summary.background_running, 2);
        assert_eq!(status.summary.background_waiting, 1);
        assert_eq!(status.summary.activity, "awaiting_human");
        assert!(
            status
                .summary
                .line
                .iter()
                .any(|seg| seg.kind == "background" && seg.count == Some(2))
        );
        assert!(
            status
                .summary
                .line
                .iter()
                .any(|seg| seg.kind == "background" && seg.code.as_deref() == Some("waiting"))
        );
    }

    #[test]
    fn needs_user_action_is_cleared_on_finish_and_active_update() {
        let mut state = SessionStatusState::new();
        state.apply_event(&ev(
            BerryEventPayload::BackgroundStarted {
                task: bg("t1", "command", "running"),
            },
            10,
        ));
        state.apply_event(&ev(
            BerryEventPayload::BackgroundAttention {
                task: bg("t1", "command", "waiting"),
            },
            11,
        ));
        assert_eq!(state.snapshot().summary.background_waiting, 1);
        state.apply_event(&ev(
            BerryEventPayload::BackgroundUpdated {
                task: bg("t1", "command", "running"),
            },
            12,
        ));
        let after = state.snapshot();
        assert_eq!(after.summary.background_waiting, 0);
        assert_eq!(after.summary.background_running, 1);

        state.apply_event(&ev(
            BerryEventPayload::BackgroundFinished {
                task: BackgroundTaskRecord {
                    task_id: "t1".into(),
                    kind: "command".into(),
                    status: "completed".into(),
                    ..Default::default()
                },
            },
            13,
        ));
        let done = state.snapshot();
        assert_eq!(done.summary.background_running, 0);
        assert_eq!(done.summary.background_waiting, 0);
        assert_eq!(
            state.background.get("t1").unwrap().needs_user_action,
            Some(false)
        );
    }

    #[test]
    fn promoted_lost_is_silent_and_mirrored_subagents_are_not_double_counted() {
        let mut state = SessionStatusState::new();
        state.apply_event(&ev(
            BerryEventPayload::BackgroundStarted {
                task: bg("call-1", "command", "running"),
            },
            10,
        ));
        state.apply_event(&ev(
            BerryEventPayload::BackgroundLost {
                task_id: "call-1".into(),
                reason: Some("promoted".into()),
            },
            11,
        ));
        assert!(state.background.is_empty());

        state.apply_event(&ev(
            BerryEventPayload::SubagentStarted {
                subagent: subagent("a1", "running"),
            },
            12,
        ));
        state.apply_event(&ev(
            BerryEventPayload::BackgroundStarted {
                task: bg("a1", "subagent", "running"),
            },
            13,
        ));
        let status = state.snapshot();
        assert_eq!(status.summary.background_running, 0);
        assert_eq!(status.summary.subagents_running, 1);
        assert_eq!(status.items.len(), 1);
        assert_eq!(status.items[0].kind, "subagent");
    }

    #[test]
    fn goal_plan_context_and_prompt_wait_feed_summary_line() {
        let mut state = SessionStatusState::new();
        state.apply_event(&ev(
            BerryEventPayload::GoalUpdated {
                goal: GoalRecord {
                    goal_id: "g1".into(),
                    objective: "ship".into(),
                    status: GoalStatus::Active,
                    rounds_started: Some(3),
                    max_rounds: Some(5),
                    ..Default::default()
                },
            },
            10,
        ));
        state.apply_event(&ev(
            BerryEventPayload::PlanUpdated {
                plan: PlanRecord {
                    plan_id: "p1".into(),
                    entries: Some(vec![
                        berry_protocol::PlanEntry {
                            content: "a".into(),
                            status: Some("completed".into()),
                            ..Default::default()
                        },
                        berry_protocol::PlanEntry {
                            content: "b".into(),
                            status: Some("in_progress".into()),
                            ..Default::default()
                        },
                    ]),
                    ..Default::default()
                },
            },
            11,
        ));
        state.apply_event(&ev(
            BerryEventPayload::UsageUpdated {
                usage: UsageRecord {
                    context_tokens: Some(85_000),
                    context_window: Some(100_000),
                    ..Default::default()
                },
            },
            12,
        ));
        state.apply_event(&ev(
            BerryEventPayload::PromptWaitChanged {
                session_id: None,
                waiting: Some(true),
                reason: Some(berry_protocol::PromptWaitReason::AgentOffline),
                since: Some(1_000),
                turn_started_at: None,
                last_progress_at: None,
                attempts: None,
                machine_busy: None,
                machine_capacity: None,
            },
            13,
        ));
        let status = state.snapshot();
        assert_eq!(status.summary.goal_progress.as_ref().unwrap().current, 3);
        assert_eq!(status.summary.goal_progress.as_ref().unwrap().total, 5);
        assert_eq!(status.summary.tasks_completed, 1);
        assert_eq!(status.summary.tasks_total, 2);
        assert_eq!(status.summary.context_percent, Some(85));
        assert_eq!(status.summary.activity, "awaiting_human");
        assert!(
            status
                .summary
                .line
                .iter()
                .any(|s| s.kind == "goal" && s.count == Some(3) && s.total == Some(5))
        );
        assert!(
            status
                .summary
                .line
                .iter()
                .any(|s| s.kind == "tasks" && s.count == Some(1) && s.total == Some(2))
        );
        assert!(status.summary.line.iter().any(|s| s.kind == "context"
            && s.count == Some(85)
            && s.severity == Some(Severity::Warning)));
    }

    #[test]
    fn snapshot_is_atomic_and_epoch_reset_clears_state() {
        let mut state = SessionStatusState::new();
        let mut first = ev(
            BerryEventPayload::BackgroundStarted {
                task: bg("t1", "command", "running"),
            },
            10,
        );
        first.epoch = Some(1);
        state.apply_event(&first);
        let mut snap = ev(
            BerryEventPayload::BackgroundSnapshot {
                tasks: vec![bg("t2", "monitor", "running")],
            },
            11,
        );
        snap.epoch = Some(1);
        state.apply_event(&snap);
        assert!(!state.background.contains_key("t1"));
        assert_eq!(state.snapshot().summary.background_running, 1);

        let mut next = BerryEvent::new(
            "e2",
            "s1",
            Channel::State,
            BerryEventPayload::BackgroundStarted {
                task: bg("t3", "command", "running"),
            },
        );
        next.timestamp = 12;
        next.epoch = Some(2);
        state.apply_event(&next);
        assert!(!state.background.contains_key("t2"));
        assert_eq!(state.snapshot().summary.background_running, 1);
    }

    #[test]
    fn active_notices_show_in_summary_without_changing_state_counts() {
        let mut state = SessionStatusState::new();
        state.active_notices.insert(
            "n1".into(),
            NoticeRecord {
                notice_id: "n1".into(),
                code: "model.rate_limited".into(),
                category: NoticeFamily::StateChange,
                topic: NoticeTopic::Model,
                severity: Severity::Warning,
                lifecycle: NoticeLifecycle::Started,
                created_at: 1,
                updated_at: 1,
                ..Default::default()
            },
        );
        let status = state.snapshot();
        assert_eq!(
            status.summary.active_notice_severity,
            Some(Severity::Warning)
        );
        assert!(
            status.summary.line.iter().any(
                |seg| seg.kind == "notice" && seg.code.as_deref() == Some("model.rate_limited")
            )
        );
    }
    #[test]
    fn backgrounded_workflow_with_terminal_subagent_is_not_counted_running() {
        let mut state = SessionStatusState::new();
        state.apply_event(&ev(
            BerryEventPayload::WorkflowBackgrounded {
                workflow: WorkflowRecord {
                    workflow_id: "wf-waualn37i".into(),
                    job_id: Some("waualn37i".into()),
                    status: "backgrounded".into(),
                    started_at: Some(1000),
                    ..Default::default()
                },
            },
            1000,
        ));
        assert_eq!(state.snapshot().summary.workflows_running, 1);

        state.apply_event(&ev(
            BerryEventPayload::SubagentStarted {
                subagent: subagent("waualn37i", "running"),
            },
            1001,
        ));
        let mut cancelled = subagent("waualn37i", "cancelled");
        cancelled.completed_at = Some(2000);
        state.apply_event(&ev(
            BerryEventPayload::SubagentCancelled {
                subagent: cancelled,
            },
            2000,
        ));

        let status = state.snapshot();
        assert_eq!(status.summary.workflows_running, 0);
        assert_eq!(status.summary.subagents_running, 0);
        let workflow = status
            .items
            .iter()
            .find(|item| item.kind == "workflow")
            .expect("workflow item");
        assert_eq!(workflow.phase, "terminal");
        assert_eq!(workflow.status, "cancelled");
        assert_eq!(workflow.settled_at, Some(2000));
    }
}
