//! Incremental domain effects (`fold_delta`) and Checkpoint baseline
//! (Berry 2.0 Architecture Constitution G1, G5).
//!
//! Instead of deserializing and rewriting an entire `SessionState` JSON blob
//! on every event (the root cause of both MySQL write amplification and Wasm
//! `k2k3-1` full-session deep clones), `fold_delta` emits fine-grained
//! [`DomainEffect`] values that Hub translates into targeted SQL upserts and
//! Client-Core translates into localized UI notifications.

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, ErrorRecord, GoalRecord, PlanRecord,
    SubagentRecord, ToolCallRecord, UsageRecord, WorkflowRecord, event_class,
};
use serde::{Deserialize, Serialize};

use crate::turn::TurnLifecycle;

/// Async side-effect queued into the transactional outbox (never executed
/// synchronously inside a WS/ingest read loop — Constitution G4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OutboxIntent {
    NotifyPermission { request_id: String },
    NotifyQuestion { request_id: String },
    NotifyTurnEnded { turn_id: String, outcome: String },
    InvalidateSessionList { reason: String },
}

/// Fine-grained incremental state mutation produced by folding one event.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "effect", rename_all = "snake_case")]
pub enum DomainEffect {
    UpdateTurnLifecycle(TurnLifecycle),
    UpsertTool(ToolCallRecord),
    UpsertSubagent(SubagentRecord),
    UpsertWorkflow(WorkflowRecord),
    RemoveWorkflow {
        workflow_id: String,
    },
    UpsertGoal(GoalRecord),
    ClearGoal {
        goal_id: Option<String>,
    },
    UpsertPlan(PlanRecord),
    RemovePlan {
        plan_id: String,
    },
    UpsertBackground(BackgroundTaskRecord),
    ReplaceBackground(Vec<BackgroundTaskRecord>),
    RemoveBackground {
        task_id: String,
    },
    RecordError(ErrorRecord),
    ResolveError {
        error_id: Option<String>,
    },
    AppendNotice {
        event_id: String,
        code: Option<String>,
        in_transcript: Option<bool>,
    },
    RecordUsage(UsageRecord),
    AdvanceContentRevision {
        seq: i64,
    },
    QueueOutbox(OutboxIntent),
}

/// Compact checkpoint baseline stored periodically so projection rebuilds for
/// 100k–1M seq sessions run in O(events since checkpoint) rather than
/// replaying from seq=0 (Constitution G5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionCheckpoint {
    pub session_id: String,
    pub epoch: i64,
    pub through_seq: i64,
    pub content_revision: i64,
    pub turn: TurnLifecycle,
    pub updated_at_ms: i64,
}

impl SessionCheckpoint {
    /// Advance this checkpoint incrementally by one authoritative event.
    pub fn apply(&mut self, event: &BerryEvent) -> Vec<DomainEffect> {
        let effects = fold_delta(&self.turn, event);
        for effect in &effects {
            match effect {
                DomainEffect::UpdateTurnLifecycle(next) => self.turn = next.clone(),
                DomainEffect::AdvanceContentRevision { seq } if *seq > self.content_revision => {
                    self.content_revision = *seq;
                }
                _ => {}
            }
        }
        if let Some(seq) = event.seq
            && seq > self.through_seq
        {
            self.through_seq = seq;
        }
        if let Some(epoch) = event.epoch
            && epoch > self.epoch
        {
            self.epoch = epoch;
        }
        self.updated_at_ms = event.timestamp;
        effects
    }
}

/// Pure incremental fold of a single [`BerryEvent`] against the current
/// [`TurnLifecycle`], returning targeted [`DomainEffect`] deltas.
pub fn fold_delta(current_turn: &TurnLifecycle, event: &BerryEvent) -> Vec<DomainEffect> {
    let mut effects = Vec::new();

    let next_turn =
        current_turn
            .clone()
            .apply_event(event.turn_id.as_deref(), &event.payload, event.timestamp);
    if next_turn != *current_turn {
        effects.push(DomainEffect::UpdateTurnLifecycle(next_turn));
    }

    let type_name = event.payload.type_name();
    if event_class::CONTENT_EVENT_TYPES.contains(&type_name)
        && let Some(seq) = event.seq
    {
        effects.push(DomainEffect::AdvanceContentRevision { seq });
    }

    match &event.payload {
        BerryEventPayload::ToolStarted { tool }
        | BerryEventPayload::ToolUpdated { tool }
        | BerryEventPayload::ToolOutput { tool }
        | BerryEventPayload::ToolDiff { tool }
        | BerryEventPayload::ToolCompleted { tool }
        | BerryEventPayload::ToolFailed { tool }
        | BerryEventPayload::ToolCancelled { tool } => {
            effects.push(DomainEffect::UpsertTool(tool.clone()));
        }
        BerryEventPayload::SubagentStarted { subagent }
        | BerryEventPayload::SubagentUpdated { subagent }
        | BerryEventPayload::SubagentCompleted { subagent }
        | BerryEventPayload::SubagentFailed { subagent }
        | BerryEventPayload::SubagentCancelled { subagent } => {
            effects.push(DomainEffect::UpsertSubagent(subagent.clone()));
        }
        BerryEventPayload::WorkflowStarted { workflow }
        | BerryEventPayload::WorkflowUpdated { workflow }
        | BerryEventPayload::WorkflowBackgrounded { workflow }
        | BerryEventPayload::WorkflowCompleted { workflow }
        | BerryEventPayload::WorkflowFailed { workflow }
        | BerryEventPayload::WorkflowCancelled { workflow } => {
            effects.push(DomainEffect::UpsertWorkflow(workflow.clone()));
        }
        BerryEventPayload::WorkflowRemoved { workflow_id } => {
            effects.push(DomainEffect::RemoveWorkflow {
                workflow_id: workflow_id.clone(),
            });
        }
        BerryEventPayload::GoalUpdated { goal } => {
            effects.push(DomainEffect::UpsertGoal(goal.clone()));
        }
        BerryEventPayload::GoalCleared { goal_id, .. } => {
            effects.push(DomainEffect::ClearGoal {
                goal_id: goal_id.clone(),
            });
        }
        BerryEventPayload::PlanUpdated { plan } => {
            effects.push(DomainEffect::UpsertPlan(plan.clone()));
        }
        BerryEventPayload::PlanRemoved { plan_id } => {
            effects.push(DomainEffect::RemovePlan {
                plan_id: plan_id.clone(),
            });
        }
        BerryEventPayload::BackgroundStarted { task }
        | BerryEventPayload::BackgroundUpdated { task }
        | BerryEventPayload::BackgroundFinished { task }
        | BerryEventPayload::BackgroundAttention { task } => {
            effects.push(DomainEffect::UpsertBackground(task.clone()));
        }
        BerryEventPayload::BackgroundSnapshot { tasks } => {
            effects.push(DomainEffect::ReplaceBackground(tasks.clone()));
        }
        BerryEventPayload::BackgroundLost { task_id, .. } => {
            effects.push(DomainEffect::RemoveBackground {
                task_id: task_id.clone(),
            });
        }
        BerryEventPayload::ErrorOccurred { error } => {
            effects.push(DomainEffect::RecordError(error.clone()));
        }
        BerryEventPayload::ErrorResolved { error_id } => {
            effects.push(DomainEffect::ResolveError {
                error_id: error_id.clone(),
            });
        }
        BerryEventPayload::Notice {
            code,
            in_transcript,
            ..
        } => {
            effects.push(DomainEffect::AppendNotice {
                event_id: event.event_id.clone(),
                code: code.clone(),
                in_transcript: *in_transcript,
            });
        }
        BerryEventPayload::UsageUpdated { usage } => {
            effects.push(DomainEffect::RecordUsage(usage.clone()));
        }
        BerryEventPayload::PermissionRequested { request } => {
            effects.push(DomainEffect::QueueOutbox(OutboxIntent::NotifyPermission {
                request_id: request.request_id.clone(),
            }));
        }
        BerryEventPayload::QuestionRequested { question } => {
            effects.push(DomainEffect::QueueOutbox(OutboxIntent::NotifyQuestion {
                request_id: question.request_id.clone(),
            }));
        }
        BerryEventPayload::TurnEnded { outcome, .. } => {
            effects.push(DomainEffect::QueueOutbox(OutboxIntent::NotifyTurnEnded {
                turn_id: event.turn_id.clone().unwrap_or_default(),
                outcome: outcome.clone(),
            }));
            effects.push(DomainEffect::QueueOutbox(
                OutboxIntent::InvalidateSessionList {
                    reason: "turn.ended".into(),
                },
            ));
        }
        _ => {}
    }

    effects
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{Channel, EventSource, Origin, StreamKind, StreamRef, WorkflowRecord};

    fn make_event(seq: i64, turn_id: &str, payload: BerryEventPayload) -> BerryEvent {
        BerryEvent {
            schema_version: 1,
            event_id: format!("ev-{seq}"),
            session_id: "s-1".into(),
            epoch: Some(0),
            seq: Some(seq),
            timestamp: 1_000 + seq * 100,
            ingested_at: Some(1_000 + seq * 100),
            channel: Channel::Transcript,
            origin: Some(Origin::Live),
            turn_id: Some(turn_id.into()),
            source: EventSource::default(),
            source_seq: Some(seq),
            parent_event_id: None,
            correlation_id: None,
            payload,
        }
    }

    #[test]
    fn golden_trace_content_revision_ignores_workflow_progress_and_converges_checkpoint() {
        let trace = vec![
            make_event(
                1,
                "turn_1",
                BerryEventPayload::TurnStarted {
                    model: None,
                    trigger: None,
                    started_modes: None,
                    attempt: None,
                },
            ),
            make_event(
                2,
                "turn_1",
                BerryEventPayload::WorkflowUpdated {
                    workflow: WorkflowRecord {
                        workflow_id: "wf-1".into(),
                        status: "running".into(),
                        ..Default::default()
                    },
                },
            ),
            make_event(
                3,
                "turn_1",
                BerryEventPayload::MessageSettled {
                    stream: StreamRef {
                        stream_id: "msg-1".into(),
                        kind: StreamKind::Text,
                    },
                    item_id: None,
                    final_text: "Done".into(),
                    supersedes_stream_id: None,
                },
            ),
            make_event(
                4,
                "turn_1",
                BerryEventPayload::TurnEnded {
                    outcome: "completed".into(),
                    stop_reason: Some("end_turn".into()),
                    num_turns: None,
                    duration_ms: Some(300),
                    error: None,

                    error_id: None,
                    error_kind: None,
                    exit_code: None,
                    signal: None,
                },
            ),
        ];

        // Full replay from seq 0
        let mut full = SessionCheckpoint {
            session_id: "s-1".into(),
            ..Default::default()
        };
        for ev in &trace {
            full.apply(ev);
        }

        // Split replay: checkpoint after seq 2, then replay seq 3..4
        let mut split = SessionCheckpoint {
            session_id: "s-1".into(),
            ..Default::default()
        };
        for ev in &trace[..2] {
            split.apply(ev);
        }
        assert_eq!(
            split.content_revision, 0,
            "workflow.updated must not advance content_revision"
        );
        for ev in &trace[2..] {
            split.apply(ev);
        }

        assert_eq!(full, split, "checkpoint + delta replay == full replay");
        assert_eq!(full.content_revision, 3);
        assert!(full.turn.is_terminal());
        assert!(!full.turn.is_running());
    }
}
