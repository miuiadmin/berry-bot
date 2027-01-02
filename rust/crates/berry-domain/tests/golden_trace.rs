//! Wave 1 golden trace: the zero-I/O domain kernel is the reference fold that
//! berry-store, berry-client-kernel and berry-client-wasm must converge to.

use berry_domain::SessionCheckpoint;
use berry_testkit::{
    GOLDEN_SESSION_ID, golden_content_revision, golden_summary, golden_trace, summarize_via_domain,
};

#[test]
fn domain_fold_matches_the_golden_summary_and_checkpoint() {
    let trace = golden_trace();
    let (checkpoint, summary) = summarize_via_domain(&trace);
    assert_eq!(summary, golden_summary());
    assert_eq!(checkpoint.content_revision, golden_content_revision());
    assert_eq!(checkpoint.through_seq, 26);
    assert_eq!(checkpoint.epoch, 1);
    assert!(checkpoint.turn.is_terminal());
    assert!(!checkpoint.turn.is_running());
}

#[test]
fn checkpoint_plus_delta_replay_equals_a_full_replay() {
    let trace = golden_trace();
    let mut split = SessionCheckpoint {
        session_id: GOLDEN_SESSION_ID.to_string(),
        ..Default::default()
    };
    for event in &trace[..13] {
        split.apply(event);
    }
    assert_eq!(split.content_revision, 10, "mid-trace content revision");
    for event in &trace[13..] {
        split.apply(event);
    }
    let (full, _) = summarize_via_domain(&trace);
    assert_eq!(split, full, "checkpoint + delta replay == full replay");
}

#[test]
fn fold_delta_emits_targeted_effects_for_every_golden_event_class() {
    use berry_domain::{DomainEffect, TurnLifecycle, fold_delta};

    let trace = golden_trace();
    let mut turn = TurnLifecycle::Idle;
    let mut seen: Vec<&'static str> = Vec::new();
    for event in &trace {
        for effect in fold_delta(&turn, event) {
            if let DomainEffect::UpdateTurnLifecycle(next) = &effect {
                turn = next.clone();
            }
            let kind = match effect {
                DomainEffect::UpdateTurnLifecycle(_) => "turn",
                DomainEffect::UpsertTool(_) => "tool",
                DomainEffect::UpsertSubagent(_) => "subagent",
                DomainEffect::UpsertWorkflow(_) => "workflow",
                DomainEffect::RemoveWorkflow { .. } => "workflow_removed",
                DomainEffect::UpsertGoal(_) => "goal",
                DomainEffect::ClearGoal { .. } => "goal_cleared",
                DomainEffect::UpsertPlan(_) => "plan",
                DomainEffect::RemovePlan { .. } => "plan_removed",
                DomainEffect::UpsertBackground(_) => "background",
                DomainEffect::ReplaceBackground(_) => "background_snapshot",
                DomainEffect::RemoveBackground { .. } => "background_lost",
                DomainEffect::RecordError(_) => "error",
                DomainEffect::ResolveError { .. } => "error_resolved",
                DomainEffect::AppendNotice { .. } => "notice",
                DomainEffect::RecordUsage(_) => "usage",
                DomainEffect::AdvanceContentRevision { .. } => "content_revision",
                DomainEffect::QueueOutbox(_) => "outbox",
            };
            if !seen.contains(&kind) {
                seen.push(kind);
            }
        }
    }
    for required in [
        "turn",
        "tool",
        "subagent",
        "workflow",
        "goal",
        "plan",
        "background",
        "error",
        "notice",
        "usage",
        "content_revision",
        "outbox",
    ] {
        assert!(
            seen.contains(&required),
            "missing effect class {required}: {seen:?}"
        );
    }
}

#[test]
fn duplicated_fault_stream_converges_to_the_same_checkpoint_and_summary() {
    use berry_testkit::{FaultControl, apply_faults};

    let trace = golden_trace();
    let duplicate_all: Vec<FaultControl> = (0..trace.len())
        .map(|i| FaultControl::Duplicate { index: 2 * i })
        .collect();
    let damaged = apply_faults(&trace, &duplicate_all);
    let (cp, summary) = summarize_via_domain(&damaged);
    assert_eq!(summary, golden_summary());
    assert_eq!(cp.content_revision, golden_content_revision());
    assert_eq!(cp.through_seq, 26);
}
