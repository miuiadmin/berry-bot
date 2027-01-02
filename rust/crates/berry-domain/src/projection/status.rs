//! Derive the unified `SessionStatusState` / `SessionStatusSummary` from the
//! shared [`SessionProjection`] (single source; no duplicate maps in clients).

use berry_protocol::{PromptWaitView, SessionStatusSummary};

use crate::notice::NoticeState;
use crate::status::SessionStatusState;
use crate::turn::{TurnLifecycle, TurnOutcome, TurnPhase};

use super::SessionProjection;

impl SessionProjection {
    /// Build the status state from this projection plus the notice registry.
    /// The caller supplies the session id/epoch (the store SQL facets do not
    /// carry them; the client tracks them on its cursor).
    pub fn status_state(
        &self,
        session_id: Option<String>,
        epoch: Option<i64>,
        notices: NoticeState,
    ) -> SessionStatusState {
        let mut state = SessionStatusState::new();
        state.session_id = session_id;
        state.epoch = epoch;
        state.goal = self.goal.clone();
        state.plan = self.plan.clone();
        state.background = self
            .background
            .iter()
            .map(|task| (task.task_id.clone(), task.clone()))
            .collect();
        state.subagents = self
            .subagents
            .iter()
            .map(|subagent| (subagent.agent_id.clone(), subagent.clone()))
            .collect();
        state.workflows = self
            .workflows
            .iter()
            .map(|workflow| (workflow.workflow_id.clone(), workflow.clone()))
            .collect();
        state.permissions = self
            .pending_permissions
            .iter()
            .map(|request| (request.request_id.clone(), request.clone()))
            .collect();
        state.questions = self
            .questions
            .iter()
            .map(|question| (question.request_id.clone(), question.clone()))
            .collect();
        state.usage = self.usage.clone();
        state.scheduled_tasks = self.scheduled_tasks.clone();
        state.last_visible_progress_at = self.last_visible_progress_at;
        state.prompt_wait = self.waiting.as_ref().map(|wait| PromptWaitView {
            waiting: wait.waiting,
            reason: wait.reason,
            since: wait.since.or(wait.timestamp),
            turn_started_at: wait.turn_started_at,
            last_progress_at: wait.last_progress_at,
            attempts: wait.attempts,
            machine_busy: wait.machine_busy,
            machine_capacity: wait.machine_capacity,
            session_id: wait.session_id.clone(),
        });

        // Turn lifecycle: an active turn is running (or already terminal when
        // the carrier kept both); without one, the last ended turn still
        // reads terminal instead of regressing to Idle.
        if let Some(turn) = &self.active_turn {
            state.turn = match turn.outcome.as_deref() {
                Some(outcome) => TurnLifecycle::Terminal {
                    turn_id: turn.turn_id.clone(),
                    outcome: TurnOutcome::from_wire(outcome, turn.error.clone()),
                    ended_at_ms: turn.ended_at.unwrap_or(self.updated_at),
                },
                None => TurnLifecycle::Running {
                    turn_id: turn.turn_id.clone(),
                    phase: TurnPhase::Thinking,
                    started_at_ms: turn.started_at.unwrap_or(0),
                    last_visible_progress_ms: turn.started_at.unwrap_or(0),
                },
            };
        } else if let Some(turn) = self.turns.iter().rev().find(|turn| turn.outcome.is_some()) {
            let outcome = turn.outcome.clone().unwrap_or_default();
            state.turn = TurnLifecycle::Terminal {
                turn_id: turn.turn_id.clone(),
                outcome: TurnOutcome::from_wire(&outcome, turn.error.clone()),
                ended_at_ms: turn.ended_at.unwrap_or(self.updated_at),
            };
        }

        for record in notices.active_records() {
            state
                .active_notices
                .insert(record.notice_id.clone(), record);
        }
        state.notices = notices;
        state.updated_at = self.updated_at;
        state
    }

    /// Store/read-side summary without a notice registry (store rows keep
    /// their own notice entries; active notice severity is carried by the
    /// projection's `notices` list only through the hourglass arms).
    pub fn status_summary(&self) -> SessionStatusSummary {
        self.status_state(None, None, NoticeState::new())
            .snapshot()
            .summary
    }
}

/// Store/read-side free-function summary (kept as a re-export compatible with
/// `berry_store::status_summary`).
pub fn status_summary(projection: &SessionProjection) -> SessionStatusSummary {
    projection.status_summary()
}
