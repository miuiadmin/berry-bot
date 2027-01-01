//! Derived unified session status projection for [`crate::state::SessionState`]
//! (W5-6). Kept in its own module to hold `state.rs` under the architecture
//! line ratchet.

use berry_domain::SessionStatusState;

use crate::state::SessionState;

impl SessionState {
    /// Rebuild the derived status sidecar from the persisted/current fields
    /// (used after applying a snapshot projection).
    pub(crate) fn rebuild_status_state(&mut self) {
        use berry_protocol::PromptWaitView;
        let previous = std::mem::take(&mut self.status_state);
        let mut status = SessionStatusState::new();
        status.session_id = Some(self.session_id.clone());
        status.epoch = Some(self.epoch);
        status.background = self
            .background
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        status.subagents = self
            .subagents
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        status.workflows = self
            .workflows
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        status.goal = self.goal.clone();
        status.plan = self.plan.clone();
        status.permissions = self
            .permissions
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        status.questions = self
            .questions
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        status.usage = self.usage.clone();
        status.prompt_wait = self.waiting.as_ref().map(|wait| PromptWaitView {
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
        status.updated_at = self
            .active_turn
            .as_ref()
            .and_then(|turn| turn.started_at)
            .unwrap_or(0);
        if let Some(turn) = &self.active_turn {
            status.turn = match turn.outcome.as_deref() {
                Some(outcome) => berry_domain::TurnLifecycle::Terminal {
                    turn_id: turn.turn_id.clone(),
                    outcome: berry_domain::TurnOutcome::from_wire(outcome, turn.error.clone()),
                    ended_at_ms: turn.ended_at.unwrap_or(status.updated_at),
                },
                None => berry_domain::TurnLifecycle::Running {
                    turn_id: turn.turn_id.clone(),
                    phase: berry_domain::TurnPhase::Thinking,
                    started_at_ms: turn.started_at.unwrap_or(0),
                    last_visible_progress_ms: turn.started_at.unwrap_or(0),
                },
            };
        } else if let Some(turn) = self.turns.last()
            && let Some(outcome) = turn.outcome.as_deref()
        {
            status.turn = berry_domain::TurnLifecycle::Terminal {
                turn_id: turn.turn_id.clone(),
                outcome: berry_domain::TurnOutcome::from_wire(outcome, turn.error.clone()),
                ended_at_ms: turn.ended_at.unwrap_or(status.updated_at),
            };
        }
        // Preserve derived notice state and scheduled tasks across a rebuild:
        // snapshot/projection payloads do not carry NoticeState, and wiping
        // them here would hide active notices from the panel.
        if previous.session_id.as_deref() == Some(self.session_id.as_str()) {
            status.notices = previous.notices;
            status.active_notices = previous.active_notices;
            status.scheduled_tasks = previous.scheduled_tasks;
            if !matches!(previous.turn, berry_domain::TurnLifecycle::Idle) {
                status.turn = previous.turn;
            }
            status.last_visible_progress_at = previous.last_visible_progress_at;
        }
        self.status_state = status;
    }
}
