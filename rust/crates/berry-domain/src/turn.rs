//! Algebraic turn lifecycle, activity-axis termination, and order-independent
//! turn-end reading (Berry 2.0 Architecture Constitution G2, G3, G7).

use std::collections::BTreeSet;

use berry_protocol::{BerryEventPayload, ToolKind};
use serde::{Deserialize, Serialize};

/// Fine-grained phase while a turn is actively running.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum TurnPhase {
    #[default]
    Thinking,
    GeneratingText,
    ToolRunning,
    AwaitingApproval,
    AwaitingAnswer,
    Retrying,
    Compacting,
    BackgroundWorking,
}

impl TurnPhase {
    /// Whether the turn is waiting on human input (so Hub stall-watch pauses).
    pub fn awaits_human(self) -> bool {
        matches!(self, Self::AwaitingApproval | Self::AwaitingAnswer)
    }
}

/// Terminal outcome of a finished turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnOutcome {
    Completed,
    Failed { code: Option<String> },
    Cancelled,
    Interrupted,
    Rejected,
}

impl TurnOutcome {
    pub fn from_wire(raw: &str, error_code: Option<String>) -> Self {
        match raw {
            "completed" | "success" => Self::Completed,
            "cancelled" | "canceled" => Self::Cancelled,
            "interrupted" => Self::Interrupted,
            "rejected" => Self::Rejected,
            _ => Self::Failed { code: error_code },
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed { .. } => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
            Self::Rejected => "rejected",
        }
    }
}

/// Algebraic lifecycle of a session's turn (G2).
///
/// Illegal combinations such as `status = "running"` alongside
/// `outcome = "completed"` + `ended_at` are unrepresentable by construction.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum TurnLifecycle {
    #[default]
    Idle,
    Queued {
        prompt_id: String,
        queued_at_ms: i64,
    },
    Dispatched {
        command_id: String,
        turn_id: String,
        dispatched_at_ms: i64,
        lease_until_ms: i64,
    },
    Running {
        turn_id: String,
        phase: TurnPhase,
        started_at_ms: i64,
        last_visible_progress_ms: i64,
    },
    Terminal {
        turn_id: String,
        outcome: TurnOutcome,
        ended_at_ms: i64,
    },
}

impl TurnLifecycle {
    /// Single authoritative `is_running` predicate across Hub, Runner, and Clients.
    pub fn is_running(&self) -> bool {
        matches!(self, Self::Dispatched { .. } | Self::Running { .. })
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Terminal { .. })
    }

    pub fn turn_id(&self) -> Option<&str> {
        match self {
            Self::Dispatched { turn_id, .. }
            | Self::Running { turn_id, .. }
            | Self::Terminal { turn_id, .. } => Some(turn_id.as_str()),
            Self::Idle | Self::Queued { .. } => None,
        }
    }

    /// Apply a `turn_id`-fenced transition. Late or stale events for a
    /// different `turn_id`, or events arriving after the same turn reached
    /// `Terminal`, are ignored idempotently (G3, G7).
    pub fn apply_event(
        self,
        turn_id: Option<&str>,
        payload: &BerryEventPayload,
        ts_ms: i64,
    ) -> Self {
        if let Self::Terminal {
            turn_id: ref done_id,
            ..
        } = self
            && turn_id == Some(done_id.as_str())
        {
            return self;
        }
        match payload {
            BerryEventPayload::TurnStarted { .. } => {
                let tid = turn_id.unwrap_or_default().to_string();
                Self::Running {
                    turn_id: tid,
                    phase: TurnPhase::Thinking,
                    started_at_ms: ts_ms,
                    last_visible_progress_ms: ts_ms,
                }
            }
            BerryEventPayload::TurnEnded { outcome, error, .. } => {
                if let Some(current_id) = self.turn_id()
                    && let Some(ev_id) = turn_id
                    && current_id != ev_id
                {
                    return self;
                }
                let tid = turn_id
                    .or_else(|| self.turn_id())
                    .unwrap_or_default()
                    .to_string();
                Self::Terminal {
                    turn_id: tid,
                    outcome: TurnOutcome::from_wire(outcome, error.clone()),
                    ended_at_ms: ts_ms,
                }
            }
            _ => match self {
                Self::Running {
                    turn_id: cur_id,
                    mut phase,
                    started_at_ms,
                    mut last_visible_progress_ms,
                } => {
                    if let Some(ev_id) = turn_id
                        && !cur_id.is_empty()
                        && ev_id != cur_id
                    {
                        return Self::Running {
                            turn_id: cur_id,
                            phase,
                            started_at_ms,
                            last_visible_progress_ms,
                        };
                    }
                    match payload {
                        BerryEventPayload::ThinkingDelta { .. }
                        | BerryEventPayload::ThinkingSnapshot { .. } => {
                            phase = TurnPhase::Thinking;
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::MessageDelta { .. }
                        | BerryEventPayload::MessageSnapshot { .. }
                        | BerryEventPayload::MessageSettled { .. } => {
                            phase = TurnPhase::GeneratingText;
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::ToolStarted { .. }
                        | BerryEventPayload::ToolUpdated { .. } => {
                            phase = TurnPhase::ToolRunning;
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::PermissionRequested { .. } => {
                            phase = TurnPhase::AwaitingApproval;
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::QuestionRequested { .. } => {
                            phase = TurnPhase::AwaitingAnswer;
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::PermissionResolved { .. }
                        | BerryEventPayload::PermissionCancelled { .. }
                        | BerryEventPayload::QuestionResolved { .. }
                        | BerryEventPayload::QuestionCancelled { .. } => {
                            if phase.awaits_human() {
                                phase = TurnPhase::Thinking;
                            }
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::ErrorRetry { .. } => {
                            phase = TurnPhase::Retrying;
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::CompactionStarted { .. } => {
                            phase = TurnPhase::Compacting;
                            last_visible_progress_ms = ts_ms;
                        }
                        BerryEventPayload::BackgroundStarted { .. }
                        | BerryEventPayload::SubagentStarted { .. }
                        | BerryEventPayload::WorkflowStarted { .. } => {
                            phase = TurnPhase::BackgroundWorking;
                            last_visible_progress_ms = ts_ms;
                        }
                        _ => {}
                    }
                    Self::Running {
                        turn_id: cur_id,
                        phase,
                        started_at_ms,
                        last_visible_progress_ms,
                    }
                }
                other => other,
            },
        }
    }
}

/// Explicit multi-axis termination guard for agent adapters (G3).
///
/// Replaces ad-hoc timers (`1s quiet close` / `120s deadline`): a process may
/// only close stdin / terminate once the main model stream has produced its
/// terminal result AND every live background task and pending human interaction
/// has drained.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TurnActivityAxes {
    pub main_result_received: bool,
    pub live_background: BTreeSet<String>,
    pub pending_interactions: BTreeSet<String>,
}

impl TurnActivityAxes {
    pub fn mark_main_result(&mut self) {
        self.main_result_received = true;
    }

    pub fn add_background(&mut self, id: impl Into<String>) {
        self.live_background.insert(id.into());
    }

    pub fn finish_background(&mut self, id: &str) {
        self.live_background.remove(id);
    }

    pub fn add_interaction(&mut self, id: impl Into<String>) {
        self.pending_interactions.insert(id.into());
    }

    pub fn resolve_interaction(&mut self, id: &str) {
        self.pending_interactions.remove(id);
    }

    pub fn can_close(&self) -> bool {
        self.main_result_received
            && self.live_background.is_empty()
            && self.pending_interactions.is_empty()
    }
}

/// Order-independent (commutative) turn-end classifier (G7, W5-3): what one
/// turn's events say its last output was.
///
/// An ordered reading is erased by a trailing event: a `ThinkingSettled` after
/// the reply once overwrote `Text` and falsely reported "ended without a text
/// reply" (`f7547f83`). This is the one type that reads a turn's events for
/// its end — the runner says the end with it (`turn_end_notice`), the hub
/// judges a silent turn with it: once a non-empty text/image reply was
/// produced it stays, and once the runner itself spoke nothing later makes
/// the turn look silent.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum CommutativeTurnEndReading {
    /// The agent produced nothing that could be a turn's last output.
    #[default]
    Nothing,
    /// The runner itself spoke after the agent's last output — a notice, an
    /// error, a permission or a question card: the end needs no saying.
    Spoke,
    /// A text reply (an image artifact counts as one too).
    Text,
    /// A thinking block of `characters` characters.
    Thinking { characters: usize },
    /// A tool call, failed or not; `kind` tells a call that waits for the
    /// person (a question, a plan to approve) from any other.
    Tool {
        name: String,
        failed: bool,
        kind: ToolKind,
    },
}

impl CommutativeTurnEndReading {
    /// Fold one event of the turn into the reading, oldest first. Only what
    /// the agent produced and what the runner itself said move it; streaming
    /// bookkeeping (usage, plans, subagents) does not.
    ///
    /// Order-independent (Constitution G7): once a non-empty text/image reply
    /// was produced, no later thinking or tool event can erase it; once the
    /// runner spoke, no later agent event makes the turn look silent.
    pub fn observe(&mut self, payload: &BerryEventPayload) {
        match payload {
            BerryEventPayload::MessageDelta { delta, .. } => {
                if !delta.trim().is_empty() {
                    *self = Self::Text;
                }
            }
            BerryEventPayload::MessageSnapshot { text, .. }
            | BerryEventPayload::MessageSettled {
                final_text: text, ..
            } => {
                if !text.trim().is_empty() {
                    *self = Self::Text;
                }
            }
            // An image or delivered file is a visible reply.
            BerryEventPayload::ArtifactImage { .. } | BerryEventPayload::ArtifactFile { .. } => {
                *self = Self::Text;
            }
            BerryEventPayload::ThinkingDelta { delta, .. } => {
                let added = delta.chars().count();
                *self = match self {
                    Self::Thinking { characters } => Self::Thinking {
                        characters: *characters + added,
                    },
                    // A text reply or a word from the runner is never erased
                    // by reasoning that arrives afterwards.
                    Self::Text | Self::Spoke => (*self).clone(),
                    _ => Self::Thinking { characters: added },
                };
            }
            BerryEventPayload::ThinkingSnapshot { text, .. } => {
                if !matches!(self, Self::Text | Self::Spoke) {
                    *self = Self::Thinking {
                        characters: text.chars().count(),
                    };
                }
            }
            BerryEventPayload::ThinkingSettled {
                final_text: text, ..
            } => {
                // Closing an open thinking stream at turn end never erases a
                // text reply already produced in this turn (Constitution G7).
                if !matches!(self, Self::Text | Self::Spoke) {
                    *self = Self::Thinking {
                        characters: text.chars().count(),
                    };
                }
            }
            BerryEventPayload::ToolStarted { tool }
            | BerryEventPayload::ToolUpdated { tool }
            | BerryEventPayload::ToolOutput { tool }
            | BerryEventPayload::ToolDiff { tool }
            | BerryEventPayload::ToolCompleted { tool }
            | BerryEventPayload::ToolFailed { tool } => {
                if !matches!(self, Self::Text | Self::Spoke) {
                    *self = Self::Tool {
                        name: tool.name.clone().unwrap_or_default(),
                        failed: matches!(payload, BerryEventPayload::ToolFailed { .. }),
                        kind: tool.kind,
                    };
                }
            }
            BerryEventPayload::ErrorOccurred { .. }
            | BerryEventPayload::ErrorRetry { .. }
            | BerryEventPayload::ErrorResolved { .. }
            | BerryEventPayload::Notice { .. }
            | BerryEventPayload::PermissionRequested { .. }
            | BerryEventPayload::PermissionResolved { .. }
            | BerryEventPayload::PermissionCancelled { .. }
            | BerryEventPayload::QuestionRequested { .. }
            | BerryEventPayload::QuestionResolved { .. }
            | BerryEventPayload::QuestionCancelled { .. } => *self = Self::Spoke,
            _ => {}
        }
    }

    /// The runner itself spoke (a line of its own, a stall notice): the turn
    /// has something to read after the agent's output.
    pub fn mark_runner_spoke(&mut self) {
        *self = Self::Spoke;
    }

    /// A tool call a turn may end on because it waits for the person: a
    /// question, or a plan to approve.
    pub fn ends_on_a_wait(&self) -> bool {
        matches!(
            self,
            Self::Tool {
                kind: ToolKind::Question | ToolKind::SwitchMode,
                ..
            }
        )
    }

    /// True when the turn ended silently without any visible text/image reply
    /// and without the runner already posting a turn-level notice.
    pub fn needs_silent_end_notice(&self) -> bool {
        match self {
            Self::Thinking { .. } => true,
            Self::Tool { .. } => !self.ends_on_a_wait(),
            Self::Nothing | Self::Spoke | Self::Text => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{StreamKind, StreamRef};

    #[test]
    fn terminal_turn_ignores_late_events_for_same_turn() {
        let mut lc = TurnLifecycle::Idle;
        lc = lc.apply_event(
            Some("turn_1"),
            &BerryEventPayload::TurnStarted {
                model: None,
                trigger: None,
                started_modes: None,
                attempt: None,
            },
            1_000,
        );
        assert!(lc.is_running());

        lc = lc.apply_event(
            Some("turn_1"),
            &BerryEventPayload::TurnEnded {
                outcome: "completed".into(),
                stop_reason: Some("end_turn".into()),
                num_turns: None,
                duration_ms: Some(500),
                error: None,

                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
            },
            1_500,
        );
        assert!(lc.is_terminal());
        assert!(!lc.is_running());

        // Late delta for turn_1 cannot resurrect it to Running.
        let after = lc.clone().apply_event(
            Some("turn_1"),
            &BerryEventPayload::MessageDelta {
                stream: StreamRef {
                    stream_id: "m1".into(),
                    kind: StreamKind::Text,
                },
                offset: 0,
                delta: "late".into(),
                revision: None,
            },
            1_600,
        );
        assert_eq!(after, lc);
    }

    #[test]
    fn activity_axes_hold_close_until_background_and_interactions_drain() {
        let mut axes = TurnActivityAxes::default();
        axes.add_background("wf-1");
        axes.add_interaction("perm-1");
        axes.mark_main_result();
        assert!(!axes.can_close());
        axes.resolve_interaction("perm-1");
        assert!(!axes.can_close());
        axes.finish_background("wf-1");
        assert!(axes.can_close());
    }

    #[test]
    fn commutative_turn_end_reading_ignores_message_before_thinking_flush_order() {
        let msg = BerryEventPayload::MessageSettled {
            stream: StreamRef {
                stream_id: "msg-1".into(),
                kind: StreamKind::Text,
            },
            item_id: None,
            final_text: "Final answer.".into(),
            supersedes_stream_id: None,
        };
        let think = BerryEventPayload::ThinkingSettled {
            stream: StreamRef {
                stream_id: "think-1".into(),
                kind: StreamKind::Reasoning,
            },
            item_id: None,
            final_text: "**Summarizing**".into(),
            supersedes_stream_id: None,
        };

        // Order A: message settled BEFORE thinking settled (historical bug).
        let mut a = CommutativeTurnEndReading::default();
        a.observe(&msg);
        a.observe(&think);
        assert!(!a.needs_silent_end_notice());

        // Order B: thinking settled BEFORE message settled.
        let mut b = CommutativeTurnEndReading::default();
        b.observe(&think);
        b.observe(&msg);
        assert!(!b.needs_silent_end_notice());

        // Thinking-only turn still triggers notice.
        let mut c = CommutativeTurnEndReading::default();
        c.observe(&think);
        assert!(c.needs_silent_end_notice());
    }
}
