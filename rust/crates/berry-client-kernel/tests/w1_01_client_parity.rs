//! Client-side regression matrix for the shared reducer (`2.2-W1-01`):
//! the client mirrors the shared projection (bounded collections, canonical
//! Notice/Error/Config rules) instead of keeping an unbounded parallel state
//! machine, and derives status from that single projection.

use berry_client_kernel::{ClientState, StateChange, apply_event};
use berry_domain::SessionStatusState;
use berry_protocol::BerryEvent;
use serde_json::{Value, json};

fn event(seq: i64, payload: Value) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": format!("ev_c_{seq}"),
        "sessionId": "s_client_w1",
        "turnId": "turn_1",
        "epoch": 1,
        "seq": seq,
        "timestamp": 2_000 + seq * 100,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "state",
        "origin": "live",
        "payload": payload,
    }))
    .expect("event fixture decodes")
}

fn replay(events: &[BerryEvent]) -> ClientState {
    let mut state = ClientState::default();
    for event in events {
        apply_event(&mut state, event);
    }
    state
}

#[test]
fn client_notices_follow_canonical_filter_fold_and_cap() {
    let mut events = vec![event(
        1,
        json!({
            "type": "notice",
            "title": "injected",
            "message": "mirror",
            "code": "injected_message",
            "inTranscript": true
        }),
    )];
    for i in 0..80 {
        events.push(event(
            i + 2,
            json!({
                "type": "notice",
                "severity": "warning",
                "title": "Retrying",
                "description": "attempt",
                "message": "still retrying"
            }),
        ));
    }
    for i in 0..70 {
        events.push(event(
            100 + i,
            json!({"type": "notice", "title": format!("distinct {i}")}),
        ));
    }
    let state = replay(&events);
    let session = state.session("s_client_w1").unwrap();
    assert_eq!(
        session.notices.len(),
        berry_domain::projection::MAX_PROJECTED_NOTICES,
        "client notices are bounded like the store projection"
    );
    assert_eq!(
        session.notices.last().unwrap().title.as_deref(),
        Some("distinct 69")
    );
    assert!(
        session
            .notices
            .iter()
            .all(|notice| notice.code.as_deref() != Some("injected_message"))
    );
}

#[test]
fn client_error_resolved_empty_string_clears_all_and_collections_are_bounded() {
    let mut state = ClientState::default();
    let mut seq = 0i64;
    let mut next = |payload: Value| {
        seq += 1;
        apply_event(&mut state, &event(seq, payload))
    };
    next(json!({"type": "error.occurred", "error": {"id": "e1", "kind": "a", "message": "one"}}));
    next(json!({"type": "error.retry", "attempt": 1, "maxAttempts": 3, "retryAfterMs": 100}));
    next(json!({"type": "error.occurred", "error": {"id": "e2", "kind": "b", "message": "two"}}));
    // Orphan retry is kept in the compatibility field until an all-clear.
    next(json!({"type": "error.resolved", "errorId": ""}));
    let session = state.session("s_client_w1").unwrap();
    assert!(session.errors.iter().all(|entry| entry.resolved));
    assert!(
        session.last_error_retry.is_none(),
        "all-clear clears the orphan retry field"
    );
    assert!(session.errors.len() <= berry_domain::projection::MAX_PROJECTED_ERRORS);

    // Many distinct errors and tools are capped, while client mirrors stay
    // exact copies of the shared projection.
    let mut state = ClientState::default();
    let mut seq = 0i64;
    let mut send = |payload: Value| {
        seq += 1;
        apply_event(&mut state, &event(seq, payload))
    };
    for i in 0..(berry_domain::projection::MAX_PROJECTED_ERRORS + 10) {
        send(json!({
            "type": "error.occurred",
            "error": {"id": format!("x{i}"), "kind": "provider_error", "message": format!("m{i}")}
        }));
    }
    for i in 0..(berry_domain::projection::MAX_PROJECTED_THREADS + 10) {
        send(json!({
            "type": "tool.started",
            "tool": {"callId": format!("call{i}"), "name": "Read"}
        }));
    }
    for i in 0..(berry_domain::projection::MAX_PROJECTED_TURNS + 5) {
        let turn = format!("turn_{i}");
        let mut started = event(seq + 1, json!({"type": "turn.started", "model": "m"}));
        started.turn_id = Some(turn.clone());
        seq += 1;
        apply_event(&mut state, &started);
        let mut ended = event(
            seq + 1,
            json!({"type": "turn.ended", "outcome": "completed"}),
        );
        ended.turn_id = Some(turn);
        seq += 1;
        apply_event(&mut state, &ended);
    }
    let session = state.session("s_client_w1").unwrap();
    assert_eq!(
        session.errors.len(),
        berry_domain::projection::MAX_PROJECTED_ERRORS
    );
    assert_eq!(
        session.tools.len(),
        berry_domain::projection::MAX_PROJECTED_THREADS
    );
    assert_eq!(session.tools_order.len(), session.tools.len());
    assert_eq!(
        session.turns.len(),
        berry_domain::projection::MAX_PROJECTED_TURNS
    );
    let projection = serde_json::to_value(&session.projection).unwrap();
    assert_eq!(
        projection["errors"].as_array().unwrap().len(),
        session.errors.len()
    );
}

#[test]
fn client_config_changed_backfills_active_turn_model() {
    let mut state = ClientState::default();
    apply_event(&mut state, &event(1, json!({"type": "turn.started"})));
    apply_event(
        &mut state,
        &event(
            2,
            json!({"type": "session.config.changed", "config": {"model": "glm-5.4"}}),
        ),
    );
    let session = state.session("s_client_w1").unwrap();
    assert_eq!(
        session.active_turn.as_ref().unwrap().model.as_deref(),
        Some("glm-5.4")
    );
    let view = state.session_view("s_client_w1").unwrap();
    assert_eq!(
        view.active_turn.as_ref().unwrap().model.as_deref(),
        Some("glm-5.4")
    );
}

#[test]
fn client_status_is_derived_from_single_projection_without_duplicate_maps() {
    let state = replay(&[
        event(1, json!({"type": "turn.started", "model": "m"})),
        event(
            2,
            json!({"type": "tool.started", "tool": {"callId": "c1", "name": "Read"}}),
        ),
        event(
            3,
            json!({"type": "background.started", "task": {"taskId": "bt1", "kind": "command", "status": "running"}}),
        ),
        event(
            4,
            json!({"type": "permission.requested", "request": {"requestId": "perm1", "title": "Allow?"}}),
        ),
        event(
            5,
            json!({"type": "turn.ended", "outcome": "completed", "stopReason": "end_turn"}),
        ),
    ]);
    let session = state.session("s_client_w1").unwrap();
    // No duplicate facet maps in the old status sidecar.
    let sidecar: &SessionStatusState = &session.status_state;
    assert!(sidecar.background.is_empty());
    assert!(sidecar.subagents.is_empty());
    assert!(sidecar.workflows.is_empty());
    assert!(sidecar.goal.is_none());
    assert!(sidecar.plan.is_none());
    assert!(sidecar.permissions.is_empty());
    assert!(sidecar.questions.is_empty());
    assert!(sidecar.usage.is_none());
    assert!(sidecar.active_notices.is_empty());

    let view = state.session_view("s_client_w1").unwrap();
    // ... yet the derived view has the full status from the projection.
    assert_eq!(view.status.background.len(), 1);
    assert_eq!(view.status.waiting.permissions.len(), 1);
    let turn = view.status.turn.as_ref().expect("terminal turn kept");
    assert_eq!(turn.state, "terminal");
    assert_eq!(turn.outcome.as_deref(), Some("completed"));
    assert!(!view.status.summary.foreground_running);
    assert_eq!(
        view.status.summary.activity, "awaiting_human",
        "pending permission derives waiting from the shared projection"
    );
    // Tool closed by turn end and mirrored in status items.
    assert_eq!(view.tools[0].status, berry_protocol::ToolStatus::Cancelled);
    assert!(matches!(
        apply_event(
            &mut ClientState::default(),
            &event(1, json!({"type": "notice", "title": "still works"}))
        )
        .as_slice(),
        [StateChange::SessionReset { .. }, StateChange::Notice { .. }]
    ));
}
