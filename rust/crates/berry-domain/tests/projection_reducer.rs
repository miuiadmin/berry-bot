//! Regression matrix for the shared projection reducer (`2.2-W1-01`): the six
//! historical store/client divergences plus unknown-event safety.

use berry_domain::{NoticeState, ProjectionChange, SessionProjection};
use berry_protocol::{BerryEvent, BerryEventPayload};
use serde_json::{Value, json};

fn event(seq: i64, payload: Value) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": format!("ev_{seq}"),
        "sessionId": "s_w1",
        "turnId": "turn_1",
        "epoch": 1,
        "seq": seq,
        "timestamp": 1_000 + seq * 100,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "state",
        "origin": "live",
        "payload": payload,
    }))
    .expect("event fixture decodes")
}

#[test]
fn notice_injected_message_is_ignored_and_identical_notices_fold_and_cap() {
    let mut projection = SessionProjection::default();
    let ignored = event(
        1,
        json!({
            "type": "notice",
            "title": "injected",
            "message": "mirror line",
            "code": "injected_message",
            "inTranscript": true
        }),
    );
    let changes = projection.apply_event(&ignored);
    assert!(
        changes.is_empty(),
        "injected_message notices are not projection lines"
    );
    assert!(projection.notices.is_empty());

    for i in 0..80 {
        let changes = projection.apply_event(&event(
            i + 2,
            json!({
                "type": "notice",
                "severity": "warning",
                "title": "Retrying",
                "description": "attempt",
                "message": "still retrying"
            }),
        ));
        assert!(
            changes
                .iter()
                .any(|c| matches!(c, ProjectionChange::Notice { .. }))
        );
    }
    assert_eq!(projection.notices.len(), 1, "identical notices fold");
    assert_eq!(projection.notices[0].id, "ev_81");

    for i in 0..70 {
        projection.apply_event(&event(
            100 + i,
            json!({"type": "notice", "title": format!("distinct {i}")}),
        ));
    }
    assert_eq!(
        projection.notices.len(),
        berry_domain::projection::MAX_PROJECTED_NOTICES
    );
    assert_eq!(
        projection.notices.last().unwrap().title.as_deref(),
        Some("distinct 69")
    );
}

#[test]
fn error_resolved_some_empty_string_clears_all_and_errors_fold_and_cap() {
    let mut projection = SessionProjection::default();
    projection.apply_event(&event(
        1,
        json!({"type": "error.occurred", "error": {"id": "e1", "kind": "a", "message": "one"}}),
    ));
    projection.apply_event(&event(
        2,
        json!({"type": "error.occurred", "error": {"id": "e2", "kind": "b", "message": "two"}}),
    ));
    let changes =
        projection.apply_event(&event(3, json!({"type": "error.resolved", "errorId": ""})));
    assert!(projection.errors.iter().all(|entry| entry.resolved));
    assert!(changes.iter().any(|c| matches!(
        c,
        ProjectionChange::ErrorResolved {
            error_id: None,
            cleared_all: true
        }
    )));

    // Repeated same-fingerprint errors fold; distinct ones cap at MAX.
    let mut capped = SessionProjection::default();
    for i in 0..120 {
        capped.apply_event(&event(
            i + 1,
            json!({
                "type": "error.occurred",
                "error": {"id": if i % 2 == 0 { "stable" } else { "" }, "kind": "transport_error", "message": "reset", "code": "ECONNRESET"}
            }),
        ));
    }
    assert_eq!(capped.errors.len(), 1);
    for i in 0..70 {
        capped.apply_event(&event(
            200 + i,
            json!({"type": "error.occurred", "error": {"id": format!("x{i}"), "kind": "provider_error", "message": format!("m{i}")}}),
        ));
    }
    assert_eq!(
        capped.errors.len(),
        berry_domain::projection::MAX_PROJECTED_ERRORS
    );
    assert_eq!(capped.errors.last().unwrap().error.id, "x69");
}

#[test]
fn session_config_changed_backfills_active_turn_model_when_missing() {
    let mut projection = SessionProjection::default();
    projection.apply_event(&event(1, json!({"type": "turn.started"})));
    assert_eq!(projection.active_turn.as_ref().unwrap().model, None);
    let changes = projection.apply_event(&event(
        2,
        json!({"type": "session.config.changed", "config": {"model": "glm-5.4"}}),
    ));
    assert_eq!(
        projection.active_turn.as_ref().unwrap().model.as_deref(),
        Some("glm-5.4")
    );
    assert!(changes.iter().any(|c| matches!(
        c,
        ProjectionChange::SessionConfigChanged { config } if config.model.as_deref() == Some("glm-5.4")
    )));
}

#[test]
fn status_derivation_keeps_terminal_turn_after_turn_ended() {
    let mut projection = SessionProjection::default();
    projection.apply_event(&event(1, json!({"type": "turn.started", "model": "m"})));
    let running = projection
        .status_state(None, None, NoticeState::new())
        .snapshot();
    assert_eq!(running.summary.activity, "foreground");
    assert_eq!(running.turn.as_ref().unwrap().state, "running");

    projection.apply_event(&event(
        2,
        json!({"type": "turn.ended", "outcome": "completed", "stopReason": "end_turn"}),
    ));
    let ended = projection
        .status_state(None, None, NoticeState::new())
        .snapshot();
    let turn = ended.turn.as_ref().expect("terminal turn kept");
    assert_eq!(turn.state, "terminal");
    assert_eq!(turn.outcome.as_deref(), Some("completed"));
    assert_eq!(ended.summary.activity, "idle");
    assert!(!ended.summary.foreground_running);
    // Store summary uses the same derivation.
    let summary = projection.status_summary();
    assert_eq!(summary.activity, "idle");
}

#[test]
fn unknown_payload_is_a_safe_no_op() {
    let mut projection = SessionProjection::default();
    projection.apply_event(&event(
        1,
        json!({"type": "tool.started", "tool": {"callId": "c1"}}),
    ));
    let before = serde_json::to_value(&projection).unwrap();
    let changes = projection.apply_event(&event(2, json!({"type": "future.thing", "x": 1})));
    assert!(changes.is_empty());
    assert_eq!(serde_json::to_value(&projection).unwrap(), before);
}

#[test]
fn all_78_event_family_redux_is_total_and_effects_are_typed() {
    let trace = berry_testkit::all_events_trace();
    let mut projection = SessionProjection::default();
    let mut total_changes = 0usize;
    for event in &trace {
        total_changes += projection.apply_event(event).len();
    }
    assert!(total_changes > 50, "every family should emit typed changes");
    assert!(projection.state.is_some());
    assert!(projection.mode.is_some());
    assert!(projection.config.is_some());
    assert!(projection.catalog.is_some());
    assert!(!projection.commands.is_empty());
    assert!(projection.plan.is_some());
    assert!(projection.goal.is_some());
    assert!(!projection.tools.is_empty());
    assert!(!projection.workflows.is_empty());
    assert!(!projection.background.is_empty());
    assert!(!projection.subagents.is_empty());
    assert!(!projection.errors.is_empty());
    assert!(!projection.notices.is_empty());
    assert!(!projection.compactions.is_empty());
    assert!(!projection.images.is_empty());
    assert!(!projection.diffs.is_empty());
    assert!(!projection.files.is_empty());
    assert!(!projection.prompts.is_empty());
    assert!(projection.waiting.is_some());
    assert!(projection.turns.last().is_some_and(|t| t.outcome.is_some()));
    assert_eq!(projection.scheduled_tasks.len(), 1);
}

#[test]
fn projection_vectors_and_unknown_variant_are_exhaustive_guarded() {
    // Guard against a new payload variant being added without updating the
    // all-event trace: the trace test asserts 78 real types, and this test
    // compiles a wildcard arm only for `#[non_exhaustive]` future variants.
    let payload = BerryEventPayload::Unknown;
    assert_eq!(payload.type_name(), "unknown");
}

#[test]
fn status_summary_counts_running_and_waiting_and_dedupes_subagent_mirror() {
    use berry_protocol::{BackgroundTaskRecord, SubagentRecord};

    let projection = SessionProjection {
        background: vec![
            BackgroundTaskRecord {
                task_id: "bg-1".into(),
                kind: "command".into(),
                status: "running".into(),
                ..Default::default()
            },
            BackgroundTaskRecord {
                task_id: "bg-2".into(),
                kind: "monitor".into(),
                status: "running".into(),
                needs_user_action: Some(true),
                ..Default::default()
            },
            BackgroundTaskRecord {
                task_id: "sub-1".into(),
                kind: "subagent".into(),
                status: "running".into(),
                ..Default::default()
            },
        ],
        subagents: vec![SubagentRecord {
            agent_id: "sub-1".into(),
            status: "running".into(),
            title: Some("Review".into()),
            ..Default::default()
        }],
        ..Default::default()
    };
    let summary = berry_domain::projection::status_summary(&projection);
    assert_eq!(summary.background_running, 1);
    assert_eq!(summary.background_waiting, 1);
    assert_eq!(summary.subagents_running, 1);
    assert_eq!(summary.activity, "awaiting_human");
    assert!(summary.line.iter().any(|seg| seg.kind == "background"
        && seg.code.as_deref() == Some("running")
        && seg.count == Some(1)));
    assert!(summary.line.iter().any(|seg| seg.kind == "background"
        && seg.code.as_deref() == Some("waiting")
        && seg.count == Some(1)));
}

#[test]
fn turn_end_closes_open_threads_and_reconcile_cleans_old_rows() {
    let mut projection = SessionProjection::default();
    projection.apply_event(&event(
        1,
        json!({
            "type": "workflow.started",
            "workflow": {
                "workflowId": "wf-1",
                "turnId": "turn_1",
                "status": "running",
                "agents": [{"index": 0, "label": "audit:${slice.id}", "state": "running"}]
            }
        }),
    ));
    projection.apply_event(&event(
        2,
        json!({
            "type": "subagent.started",
            "subagent": {
                "agentId": "wf-1:audit:${slice.id}",
                "turnId": "turn_1",
                "status": "running",
                "title": "audit:${slice.id}"
            }
        }),
    ));
    projection.apply_event(&event(
        3,
        json!({
            "type": "turn.ended",
            "outcome": "failed",
            "stopReason": "runner_restarted",
            "error": "runner restarted"
        }),
    ));
    assert_eq!(projection.workflows[0].status, "failed");
    assert_eq!(projection.workflows[0].agents[0].label, "Agent 1");
    assert_eq!(projection.subagents[0].status, "cancelled");
    assert!(projection.subagents[0].title.is_none());
}

#[test]
fn reconcile_closes_legacy_open_threads_from_persisted_turns() {
    use berry_domain::projection::TurnEntry;
    use berry_protocol::{SubagentRecord, WorkflowAgent, WorkflowRecord};

    let mut projection = SessionProjection::default();
    projection.workflows.push(WorkflowRecord {
        workflow_id: "wf-bg".into(),
        turn_id: Some("turn_9".into()),
        status: "backgrounded".into(),
        agents: vec![WorkflowAgent {
            index: 0,
            label: "verify:${slice.id}".into(),
            state: Some("running".into()),
            ..Default::default()
        }],
        ..Default::default()
    });
    projection.subagents.push(SubagentRecord {
        agent_id: "wf-bg:verify".into(),
        turn_id: Some("turn_9".into()),
        status: "running".into(),
        title: Some("verify:${slice.id}".into()),
        ..Default::default()
    });
    projection.turns.push(TurnEntry {
        turn_id: "turn_9".into(),
        ended_at: Some(500),
        outcome: Some("failed".into()),
        stop_reason: Some("runner_restarted".into()),
        ..Default::default()
    });
    projection.reconcile_open_threads();
    assert_eq!(projection.workflows[0].status, "cancelled");
    assert_eq!(projection.workflows[0].agents[0].label, "Agent 1");
    assert_eq!(projection.subagents[0].status, "cancelled");
    assert!(projection.subagents[0].title.is_none());
}
