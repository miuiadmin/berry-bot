//! Golden-fixture tests for the pure state machine (`apply_event`).
//!
//! Events are built as raw JSON (camelCase wire shape) and decoded into
//! `BerryEvent` via serde, so these tests also guard the wire contract.

use berry_client_kernel::*;
use berry_protocol::{BerryEvent, EventCursor, GoalStatus, StreamKind, ToolStatus};
use serde_json::{Value, json};

fn make_event(session: &str, event_id: &str, epoch: i64, seq: i64, payload: Value) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": epoch,
        "seq": seq,
        "timestamp": 1_000 + seq,
        "source": {"kind": "agent", "agent": "claude", "backend": "claude-stream-json"},
        "channel": "transcript",
        "origin": "live",
        "payload": payload
    }))
    .expect("event fixture must decode as BerryEvent")
}

fn make_turn_event(
    session: &str,
    event_id: &str,
    epoch: i64,
    seq: i64,
    turn_id: &str,
    payload: Value,
) -> BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "turnId": turn_id,
        "epoch": epoch,
        "seq": seq,
        "timestamp": 1_000 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "payload": payload
    }))
    .expect("turn event fixture must decode")
}

fn session<'a>(state: &'a ClientState, id: &str) -> &'a SessionState {
    state
        .sessions
        .get(id)
        .unwrap_or_else(|| panic!("session {id} must exist"))
}

// ---------------------------------------------------------------------------
// a) message.delta / message.settled / dedup / desync / revision
// ---------------------------------------------------------------------------

#[test]
fn message_delta_then_settled_and_duplicate_event_id_is_idempotent() {
    let mut state = ClientState::default();
    let sid = "sess_msg";

    let delta1 = make_event(
        sid,
        "evt_m1",
        1,
        1,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": 0,
            "delta": "Hello "
        }),
    );
    let changes = apply_event(&mut state, &delta1);
    // First hub event with epoch 1 bumps the session epoch from 0 -> 1.
    assert!(matches!(
        changes.first(),
        Some(StateChange::SessionReset { epoch: 1, .. })
    ));
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::StreamDelta { stream_id, kind: StreamKind::Text, offset: 6, delta, .. }
            if stream_id == "s1" && delta == "Hello "
    )));
    {
        let s = session(&state, sid);
        assert_eq!(s.epoch, 1);
        assert_eq!(s.cursor, Some(EventCursor::new(1, 1)));
        assert_eq!(s.last_seq, 1);
        let buf = &s.streams["s1"];
        assert_eq!(buf.text, "Hello ");
        assert_eq!(buf.offset, 6);
        assert!(!buf.needs_resync);
    }

    let delta2 = make_event(
        sid,
        "evt_m2",
        1,
        2,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": 6,
            "delta": "world"
        }),
    );
    let changes = apply_event(&mut state, &delta2);
    assert!(matches!(
        changes.as_slice(),
        [StateChange::StreamDelta { offset: 11, delta, .. }] if delta == "world"
    ));
    assert_eq!(session(&state, sid).streams["s1"].text, "Hello world");
    assert_eq!(session(&state, sid).cursor, Some(EventCursor::new(1, 2)));

    // Duplicate broadcast of the same eventId is ignored (no changes, no drift).
    let duplicate = apply_event(&mut state, &delta2);
    assert!(duplicate.is_empty());
    assert_eq!(session(&state, sid).streams["s1"].text, "Hello world");
    assert_eq!(session(&state, sid).cursor, Some(EventCursor::new(1, 2)));
    // Even a duplicate eventId carrying a different seq is ignored.
    let mut forged = delta2.clone();
    forged.seq = Some(99);
    assert!(apply_event(&mut state, &forged).is_empty());
    assert_eq!(session(&state, sid).cursor, Some(EventCursor::new(1, 2)));

    let settled = make_turn_event(
        sid,
        "evt_m3",
        1,
        3,
        "turn_1",
        json!({
            "type": "message.settled",
            "stream": {"streamId": "s1", "kind": "text"},
            "itemId": "m1",
            "finalText": "Hello world"
        }),
    );
    let changes = apply_event(&mut state, &settled);
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::StreamRemoved { stream_id, .. } if stream_id == "s1"
    )));
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::MessageSettled { item_id, kind: MessageKind::Message, text, .. }
            if item_id == "m1" && text == "Hello world"
    )));

    let s = session(&state, sid);
    assert!(s.streams.is_empty(), "settled stream must be removed");
    assert_eq!(s.messages.len(), 1);
    let msg = &s.messages[0];
    assert_eq!(msg.id, "m1");
    assert_eq!(msg.role, MessageRole::Assistant);
    assert_eq!(msg.kind, MessageKind::Message);
    assert_eq!(msg.text, "Hello world");
    assert_eq!(msg.turn_id.as_deref(), Some("turn_1"));
    assert_eq!(msg.seq, Some(3));
    assert_eq!(msg.timestamp, Some(1003));
    assert_eq!(msg.stream_id.as_deref(), Some("s1"));

    // Re-applying the settled event (same eventId) changes nothing.
    assert!(apply_event(&mut state, &settled).is_empty());
    assert_eq!(session(&state, sid).messages.len(), 1);

    // A second settled with same itemId replaces the message (no duplicate).
    let settled_again = make_turn_event(
        sid,
        "evt_m4",
        1,
        4,
        "turn_1",
        json!({
            "type": "message.settled",
            "stream": {"streamId": "s1", "kind": "text"},
            "itemId": "m1",
            "finalText": "Hello world!"
        }),
    );
    apply_event(&mut state, &settled_again);
    let s = session(&state, sid);
    assert_eq!(s.messages.len(), 1);
    assert_eq!(s.messages[0].text, "Hello world!");
}

#[test]
fn message_delta_wrong_offset_marks_stream_and_session_needs_resync() {
    let mut state = ClientState::default();
    let sid = "sess_desync";

    // Delta with a non-zero offset on a brand-new stream: cannot append.
    let bad = make_event(
        sid,
        "evt_d1",
        1,
        1,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s2", "kind": "text"},
            "offset": 5,
            "delta": "tail"
        }),
    );
    let changes = apply_event(&mut state, &bad);
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::StreamDesync { stream_id, .. } if stream_id == "s2"
    )));
    assert!(changes.iter().any(|c| matches!(
        c, StateChange::NeedsResync { reason, .. } if reason.contains("stream_offset_mismatch")
    )));
    {
        let s = session(&state, sid);
        assert!(s.needs_resync);
        assert!(
            s.resync_reason
                .as_deref()
                .unwrap_or("")
                .contains("stream_offset_mismatch:s2")
        );
        let buf = &s.streams["s2"];
        assert!(buf.needs_resync);
        assert_eq!(buf.text, "", "mismatched delta must not be appended");
    }

    // Snapshot at revision 2 overwrites the buffer and clears the stream flag.
    let snap = make_event(
        sid,
        "evt_d2",
        1,
        2,
        json!({
            "type": "message.snapshot",
            "stream": {"streamId": "s2", "kind": "text"},
            "offset": 5,
            "revision": 2,
            "text": "Hello"
        }),
    );
    let changes = apply_event(&mut state, &snap);
    assert!(matches!(
        changes.as_slice(),
        [StateChange::StreamSnapshot { stream_id, revision: 2, text, .. }]
            if stream_id == "s2" && text == "Hello"
    ));
    {
        let buf = &session(&state, sid).streams["s2"];
        assert_eq!(buf.text, "Hello");
        assert_eq!(buf.revision, 2);
        assert!(!buf.needs_resync);
    }

    // Now offset 5 matches the buffered length -> append works.
    let good = make_event(
        sid,
        "evt_d3",
        1,
        3,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s2", "kind": "text"},
            "offset": 5,
            "delta": " world"
        }),
    );
    let changes = apply_event(&mut state, &good);
    assert!(matches!(
        changes.as_slice(),
        [StateChange::StreamDelta { offset: 11, .. }]
    ));
    assert_eq!(session(&state, sid).streams["s2"].text, "Hello world");

    // A later delta with a stale offset keeps existing text and re-flags resync.
    let bad2 = make_event(
        sid,
        "evt_d4",
        1,
        4,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s2", "kind": "text"},
            "offset": 2,
            "delta": "X"
        }),
    );
    let changes = apply_event(&mut state, &bad2);
    assert!(
        changes
            .iter()
            .any(|c| matches!(c, StateChange::NeedsResync { .. }))
    );
    let buf = &session(&state, sid).streams["s2"];
    assert_eq!(buf.text, "Hello world", "existing text is preserved");
    assert!(buf.needs_resync);
}

#[test]
fn message_snapshot_revision_ordering() {
    let mut state = ClientState::default();
    let sid = "sess_rev";

    let snap = |event_id: &str, seq: i64, revision: u64, text: &str| {
        make_event(
            sid,
            event_id,
            1,
            seq,
            json!({
                "type": "message.snapshot",
                "stream": {"streamId": "s1", "kind": "text"},
                "offset": text.len() as u64,
                "revision": revision,
                "text": text
            }),
        )
    };

    apply_event(&mut state, &snap("evt_r1", 1, 5, "v5"));
    assert_eq!(session(&state, sid).streams["s1"].text, "v5");

    // Lower revision snapshot is ignored.
    let changes = apply_event(&mut state, &snap("evt_r2", 2, 3, "v3"));
    assert!(changes.is_empty());
    assert_eq!(session(&state, sid).streams["s1"].text, "v5");
    assert_eq!(session(&state, sid).streams["s1"].revision, 5);

    // Higher revision overwrites.
    let changes = apply_event(&mut state, &snap("evt_r3", 3, 6, "v6"));
    assert!(matches!(
        changes.as_slice(),
        [StateChange::StreamSnapshot { revision: 6, text, .. }] if text == "v6"
    ));
    assert_eq!(session(&state, sid).streams["s1"].text, "v6");
}

#[test]
fn message_settled_supersedes_other_stream() {
    let mut state = ClientState::default();
    let sid = "sess_super";
    apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_s1",
            1,
            1,
            json!({
                "type": "message.delta",
                "stream": {"streamId": "draft", "kind": "text"},
                "offset": 0,
                "delta": "draft text"
            }),
        ),
    );
    apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_s2",
            1,
            2,
            json!({
                "type": "message.settled",
                "stream": {"streamId": "final", "kind": "text"},
                "itemId": "m_final",
                "finalText": "final text",
                "supersedesStreamId": "draft"
            }),
        ),
    );
    let s = session(&state, sid);
    assert!(s.streams.is_empty(), "superseded stream must be removed");
    assert_eq!(s.messages.len(), 1);
    assert_eq!(s.messages[0].id, "m_final");
    assert_eq!(s.messages[0].text, "final text");
}

// ---------------------------------------------------------------------------
// b) thinking.* mirrors message.* with kind = reasoning / thinking
// ---------------------------------------------------------------------------

#[test]
fn thinking_deltas_and_settled_land_as_thinking_messages() {
    let mut state = ClientState::default();
    let sid = "sess_think";

    let d1 = make_event(
        sid,
        "evt_t1",
        1,
        1,
        json!({
            "type": "thinking.delta",
            "stream": {"streamId": "th1", "kind": "reasoning"},
            "offset": 0,
            "delta": "Think"
        }),
    );
    let changes = apply_event(&mut state, &d1);
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::StreamDelta {
            kind: StreamKind::Reasoning,
            offset: 5,
            ..
        }
    )));
    assert_eq!(
        session(&state, sid).streams["th1"].kind,
        StreamKind::Reasoning
    );

    let d2 = make_event(
        sid,
        "evt_t2",
        1,
        2,
        json!({
            "type": "thinking.delta",
            "stream": {"streamId": "th1", "kind": "reasoning"},
            "offset": 5,
            "delta": "ing"
        }),
    );
    apply_event(&mut state, &d2);
    assert_eq!(session(&state, sid).streams["th1"].text, "Thinking");

    let settled = make_event(
        sid,
        "evt_t3",
        1,
        3,
        json!({
            "type": "thinking.settled",
            "stream": {"streamId": "th1", "kind": "reasoning"},
            "itemId": "thm1",
            "finalText": "Thinking"
        }),
    );
    let changes = apply_event(&mut state, &settled);
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::MessageSettled { item_id, kind: MessageKind::Thinking, text, .. }
            if item_id == "thm1" && text == "Thinking"
    )));
    let s = session(&state, sid);
    assert!(s.streams.is_empty());
    assert_eq!(s.messages.len(), 1);
    assert_eq!(s.messages[0].id, "thm1");
    assert_eq!(s.messages[0].kind, MessageKind::Thinking);
    assert_eq!(s.messages[0].role, MessageRole::Assistant);
    assert_eq!(s.messages[0].text, "Thinking");
}

#[test]
fn thinking_snapshot_overwrites_when_revision_is_not_lower() {
    let mut state = ClientState::default();
    let sid = "sess_think_rev";
    let snap = |event_id: &str, seq: i64, revision: u64, text: &str| {
        make_event(
            sid,
            event_id,
            1,
            seq,
            json!({
                "type": "thinking.snapshot",
                "stream": {"streamId": "th9", "kind": "reasoning"},
                "offset": 0,
                "revision": revision,
                "text": text
            }),
        )
    };
    apply_event(&mut state, &snap("evt_ts1", 1, 2, "first"));
    assert_eq!(session(&state, sid).streams["th9"].text, "first");
    assert_eq!(
        session(&state, sid).streams["th9"].kind,
        StreamKind::Reasoning
    );
    // Lower revision ignored
    apply_event(&mut state, &snap("evt_ts2", 2, 1, "stale"));
    assert_eq!(session(&state, sid).streams["th9"].text, "first");
    // Equal/higher revision replaces
    apply_event(&mut state, &snap("evt_ts3", 3, 3, "newer"));
    assert_eq!(session(&state, sid).streams["th9"].text, "newer");
}

// ---------------------------------------------------------------------------
// c) tool.* merge into one ToolCallRecord per callId, order preserved
// ---------------------------------------------------------------------------

#[test]
fn tool_lifecycle_merges_by_call_id_and_preserves_first_seen_order() {
    let mut state = ClientState::default();
    let sid = "sess_tools";

    let events = vec![
        make_event(
            sid,
            "evt_tool_1",
            1,
            1,
            json!({
                "type": "tool.started",
                "tool": {
                    "callId": "call_1",
                    "name": "Read",
                    "kind": "read",
                    "status": "in_progress",
                    "input": {"path": "a.rs"}
                }
            }),
        ),
        make_event(
            sid,
            "evt_tool_2",
            1,
            2,
            json!({
                "type": "tool.updated",
                "tool": {
                    "callId": "call_1",
                    "status": "in_progress",
                    "title": "Reading a.rs",
                    "progress": {"percent": 50}
                }
            }),
        ),
        make_event(
            sid,
            "evt_tool_3",
            1,
            3,
            json!({
                "type": "tool.completed",
                "tool": {
                    "callId": "call_1",
                    "status": "completed",
                    "output": {"text": "file contents"},
                    "exitCode": 0
                }
            }),
        ),
        // Status omitted -> implied from event type (started -> in_progress).
        make_event(
            sid,
            "evt_tool_4",
            1,
            4,
            json!({
                "type": "tool.started",
                "tool": {"callId": "call_2", "name": "Bash", "kind": "execute"}
            }),
        ),
        // Status omitted -> implied failed.
        make_event(
            sid,
            "evt_tool_5",
            1,
            5,
            json!({
                "type": "tool.failed",
                "tool": {"callId": "call_2", "error": "boom"}
            }),
        ),
        make_event(
            sid,
            "evt_tool_6",
            1,
            6,
            json!({
                "type": "tool.started",
                "tool": {"callId": "call_3", "name": "Edit", "kind": "edit"}
            }),
        ),
        // Status omitted -> implied cancelled.
        make_event(
            sid,
            "evt_tool_7",
            1,
            7,
            json!({
                "type": "tool.cancelled",
                "tool": {"callId": "call_3"}
            }),
        ),
    ];

    let mut last_changes = Vec::new();
    for event in &events {
        last_changes = apply_event(&mut state, event);
    }

    let s = session(&state, sid);
    assert_eq!(s.tools_order, vec!["call_1", "call_2", "call_3"]);
    assert_eq!(s.tools.len(), 3);

    let c1 = &s.tools["call_1"];
    assert_eq!(c1.name.as_deref(), Some("Read"));
    assert_eq!(c1.title.as_deref(), Some("Reading a.rs"));
    assert_eq!(c1.kind, berry_protocol::ToolKind::Read);
    assert_eq!(c1.status, ToolStatus::Completed);
    assert_eq!(c1.input, Some(json!({"path": "a.rs"})));
    assert_eq!(c1.output, Some(json!({"text": "file contents"})));
    assert_eq!(c1.progress, Some(json!({"percent": 50})));
    assert_eq!(c1.exit_code, Some(0));

    let c2 = &s.tools["call_2"];
    assert_eq!(c2.name.as_deref(), Some("Bash"));
    assert_eq!(c2.status, ToolStatus::Failed);
    assert_eq!(c2.error.as_deref(), Some("boom"));

    let c3 = &s.tools["call_3"];
    assert_eq!(c3.status, ToolStatus::Cancelled);

    assert!(matches!(
        last_changes.as_slice(),
        [StateChange::ToolUpdated { call_id, status: ToolStatus::Cancelled, .. }]
            if call_id == "call_3"
    ));

    // View exposes tools in first-seen order.
    let view = state.session_view(sid).unwrap();
    let ids: Vec<&str> = view.tools.iter().map(|t| t.call_id.as_str()).collect();
    assert_eq!(ids, vec!["call_1", "call_2", "call_3"]);
}

#[test]
fn tool_output_and_diff_events_update_same_record() {
    let mut state = ClientState::default();
    let sid = "sess_tool_out";
    apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_o1",
            1,
            1,
            json!({"type": "tool.started", "tool": {"callId": "c1", "name": "Bash", "kind": "execute"}}),
        ),
    );
    let changes = apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_o2",
            1,
            2,
            json!({"type": "tool.output", "tool": {"callId": "c1", "output": {"stdout": "line1"}}}),
        ),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::ToolUpdated { call_id, status: ToolStatus::InProgress, .. }] if call_id == "c1"
    ));
    let changes = apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_o3",
            1,
            3,
            json!({
                "type": "tool.diff",
                "tool": {
                    "callId": "c1",
                    "changes": [{"path": "a.rs", "operation": "edit", "diff": "@@ -1 +1 @@"}]
                }
            }),
        ),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::ToolUpdated {
            status: ToolStatus::InProgress,
            ..
        }]
    ));
    let tool = &session(&state, sid).tools["c1"];
    assert_eq!(tool.output, Some(json!({"stdout": "line1"})));
    assert_eq!(tool.changes.as_ref().map(|c| c.len()), Some(1));
    assert_eq!(tool.changes.as_ref().unwrap()[0].path, "a.rs");
    assert_eq!(tool.status, ToolStatus::InProgress);
}

// ---------------------------------------------------------------------------
// d) turn.started / turn.updated / turn.ended
// ---------------------------------------------------------------------------

#[test]
fn turn_started_updated_ended_records_outcome_and_clears_active() {
    let mut state = ClientState::default();
    let sid = "sess_turn";

    let started = make_turn_event(
        sid,
        "evt_tu1",
        1,
        1,
        "turn_1",
        json!({
            "type": "turn.started",
            "trigger": "user_prompt",
            "model": "glm-5.4",
            "attempt": 1
        }),
    );
    let changes = apply_event(&mut state, &started);
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::TurnStarted { turn_id, .. } if turn_id == "turn_1"
    )));
    {
        let s = session(&state, sid);
        let active = s.active_turn.as_ref().expect("active turn");
        assert_eq!(active.turn_id, "turn_1");
        assert_eq!(active.started_at, Some(1001));
        assert_eq!(active.trigger.as_deref(), Some("user_prompt"));
        assert_eq!(active.model.as_deref(), Some("glm-5.4"));
        assert_eq!(active.attempt, Some(1));
        assert_eq!(active.status.as_deref(), Some("running"));
    }

    let updated = make_turn_event(
        sid,
        "evt_tu2",
        1,
        2,
        "turn_1",
        json!({"type": "turn.updated", "status": "streaming", "data": {"step": 2}}),
    );
    let changes = apply_event(&mut state, &updated);
    assert!(matches!(
        changes.as_slice(),
        [StateChange::TurnUpdated { status: Some(status), .. }] if status == "streaming"
    ));
    {
        let active = session(&state, sid).active_turn.as_ref().unwrap();
        assert_eq!(active.status.as_deref(), Some("streaming"));
        assert_eq!(active.data, Some(json!({"step": 2})));
    }

    let ended = make_turn_event(
        sid,
        "evt_tu3",
        1,
        3,
        "turn_1",
        json!({
            "type": "turn.ended",
            "outcome": "completed",
            "stopReason": "end_turn",
            "numTurns": 3,
            "durationMs": 1234
        }),
    );
    let changes = apply_event(&mut state, &ended);
    assert!(matches!(
        changes.as_slice(),
        [StateChange::TurnEnded { turn_id, outcome, .. }]
            if turn_id == "turn_1" && outcome == "completed"
    ));
    let s = session(&state, sid);
    assert!(s.active_turn.is_none(), "active turn must be cleared");
    assert_eq!(s.turns.len(), 1);
    let turn = &s.turns[0];
    assert_eq!(turn.turn_id, "turn_1");
    assert_eq!(turn.outcome.as_deref(), Some("completed"));
    // A finished turn's status says so: it was `running` at turn.started.
    assert_eq!(turn.status.as_deref(), Some("completed"));
    assert_eq!(turn.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(turn.num_turns, Some(3));
    assert_eq!(turn.duration_ms, Some(1234));
    assert_eq!(turn.started_at, Some(1001));
    assert_eq!(turn.ended_at, Some(1003));
}

// ---------------------------------------------------------------------------
// e) goal / workflow / background / subagent / plan / permission / question /
//    usage / errors / notices / compaction / prompts / artifacts
// ---------------------------------------------------------------------------

#[test]
fn plan_goal_workflow_background_subagent_lifecycles() {
    let mut state = ClientState::default();
    let sid = "sess_state_objs";
    let mut seq = 0i64;
    let mut send = |state: &mut ClientState, payload: Value| -> Vec<StateChange> {
        seq += 1;
        let ev = make_event(sid, &format!("evt_obj_{seq}"), 1, seq, payload);
        apply_event(state, &ev)
    };

    // plan.updated -> plan.removed
    let changes = send(
        &mut state,
        json!({
            "type": "plan.updated",
            "plan": {
                "planId": "p1",
                "kind": "todo_list",
                "status": "active",
                "entries": [{"id": "e1", "content": "do x", "status": "pending"}]
            }
        }),
    );
    // First event of epoch 1 also emits SessionReset (epoch 0 -> 1).
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::PlanChanged { plan_id, .. } if plan_id == "p1"
    )));
    let plan = session(&state, sid).plan.as_ref().expect("plan");
    assert_eq!(plan.plan_id, "p1");
    assert_eq!(plan.entries.as_ref().map(|e| e.len()), Some(1));
    let changes = send(&mut state, json!({"type": "plan.removed", "planId": "p1"}));
    assert!(matches!(
        changes.as_slice(),
        [StateChange::PlanRemoved { plan_id, .. }] if plan_id == "p1"
    ));
    assert!(session(&state, sid).plan.is_none());

    // goal.updated(active) -> goal.updated(complete) -> goal.cleared
    let changes = send(
        &mut state,
        json!({
            "type": "goal.updated",
            "goal": {"goalId": "g1", "objective": "ship it", "status": "active"}
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::GoalChanged { goal_id, status: GoalStatus::Active, .. }] if goal_id == "g1"
    ));
    assert_eq!(
        session(&state, sid).goal.as_ref().unwrap().status,
        GoalStatus::Active
    );

    let changes = send(
        &mut state,
        json!({
            "type": "goal.updated",
            "goal": {"goalId": "g1", "objective": "ship it", "status": "complete"}
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::GoalChanged {
            status: GoalStatus::Complete,
            ..
        }]
    ));
    assert_eq!(
        session(&state, sid).goal.as_ref().unwrap().status,
        GoalStatus::Complete
    );

    let changes = send(
        &mut state,
        json!({"type": "goal.cleared", "goalId": "g1", "reason": "met"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::GoalCleared {
            goal_id: Some(_),
            ..
        }]
    ));
    assert!(session(&state, sid).goal.is_none());

    // goal.command is recorded (no goal change).
    send(
        &mut state,
        json!({"type": "goal.command", "action": "set", "objective": "new"}),
    );
    assert_eq!(session(&state, sid).goal_commands.len(), 1);
    assert_eq!(session(&state, sid).goal_commands[0].action, "set");

    // workflow.started -> completed -> removed
    let changes = send(
        &mut state,
        json!({
            "type": "workflow.started",
            "workflow": {"workflowId": "w1", "name": "flow", "status": "running"}
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::WorkflowChanged { workflow_id, status, .. }]
            if workflow_id == "w1" && status == "running"
    ));
    let changes = send(
        &mut state,
        json!({
            "type": "workflow.completed",
            "workflow": {"workflowId": "w1", "status": "completed", "returnValue": "done"}
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::WorkflowChanged { status, .. }] if status == "completed"
    ));
    let wf = &session(&state, sid).workflows["w1"];
    assert_eq!(wf.status, "completed");
    assert_eq!(wf.name.as_deref(), Some("flow"));
    assert_eq!(wf.return_value.as_deref(), Some("done"));

    let changes = send(
        &mut state,
        json!({"type": "workflow.removed", "workflowId": "w1"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::WorkflowRemoved { workflow_id, .. }] if workflow_id == "w1"
    ));
    assert!(session(&state, sid).workflows.is_empty());

    // background.started -> updated -> snapshot (replace) -> finished -> attention -> lost
    send(
        &mut state,
        json!({"type": "background.started", "task": {"taskId": "bt1", "kind": "command", "label": "build", "status": "running"}}),
    );
    send(
        &mut state,
        json!({"type": "background.updated", "task": {"taskId": "bt1", "label": "build 2"}}),
    );
    {
        let task = &session(&state, sid).background["bt1"];
        assert_eq!(task.label.as_deref(), Some("build 2"));
        assert_eq!(task.status, "running");
    }
    let changes = send(
        &mut state,
        json!({
            "type": "background.snapshot",
            "tasks": [
                {"taskId": "bt2", "kind": "monitor", "status": "running"},
                {"taskId": "bt3", "kind": "command", "status": "running"}
            ]
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::BackgroundSnapshot { count: 2, .. }]
    ));
    {
        let bg = &session(&state, sid).background;
        assert_eq!(bg.len(), 2);
        assert!(!bg.contains_key("bt1"), "snapshot replaces the whole table");
        assert!(bg.contains_key("bt2") && bg.contains_key("bt3"));
    }
    send(
        &mut state,
        json!({"type": "background.finished", "task": {"taskId": "bt2", "status": "completed", "exitCode": 0}}),
    );
    {
        let task = &session(&state, sid).background["bt2"];
        assert_eq!(task.status, "completed");
        assert!(task.settled_at.is_some(), "finished task gets a settledAt");
    }
    send(
        &mut state,
        json!({"type": "background.attention", "task": {"taskId": "bt3"}}),
    );
    assert_eq!(
        session(&state, sid).background["bt3"].needs_user_action,
        Some(true)
    );
    let changes = send(
        &mut state,
        json!({"type": "background.lost", "taskId": "bt3", "reason": "gone"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::BackgroundLost { task_id, .. }] if task_id == "bt3"
    ));
    {
        let bg = &session(&state, sid).background;
        assert_eq!(bg.len(), 2);
        assert!(bg.contains_key("bt2"));
        assert_eq!(bg["bt3"].status, "lost");
        assert_eq!(bg["bt3"].needs_user_action, Some(false));
    }

    // subagent.started -> completed
    send(
        &mut state,
        json!({"type": "subagent.started", "subagent": {"agentId": "sa1", "title": "helper", "status": "running"}}),
    );
    let changes = send(
        &mut state,
        json!({"type": "subagent.completed", "subagent": {"agentId": "sa1", "status": "completed", "result": "ok"}}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::SubagentChanged { agent_id, status, .. }]
            if agent_id == "sa1" && status == "completed"
    ));
    let sa = &session(&state, sid).subagents["sa1"];
    assert_eq!(sa.status, "completed");
    assert_eq!(sa.title.as_deref(), Some("helper"));
    assert_eq!(sa.result.as_deref(), Some("ok"));
}

#[test]
fn permissions_questions_usage_errors_notices_compaction_and_prompts() {
    let mut state = ClientState::default();
    let sid = "sess_misc";
    let mut seq = 0i64;
    let mut send = |state: &mut ClientState, payload: Value| -> Vec<StateChange> {
        seq += 1;
        let ev = make_event(sid, &format!("evt_misc_{seq}"), 1, seq, payload);
        apply_event(state, &ev)
    };

    // permission.requested -> resolved
    let changes = send(
        &mut state,
        json!({
            "type": "permission.requested",
            "request": {
                "requestId": "perm1",
                "toolCallId": "call_9",
                "title": "Allow edit?",
                "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}]
            }
        }),
    );
    // First event of epoch 1 also emits SessionReset (epoch 0 -> 1).
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::PermissionRequested { request_id, .. } if request_id == "perm1"
    )));
    assert!(session(&state, sid).permissions.contains_key("perm1"));

    let changes = send(
        &mut state,
        json!({
            "type": "permission.resolved",
            "requestId": "perm1",
            "optionId": "allow",
            "outcome": "approved",
            "resolvedBy": "user"
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::PermissionResolved { request_id, outcome, .. }]
            if request_id == "perm1" && outcome == "approved"
    ));
    {
        let s = session(&state, sid);
        assert!(
            s.permissions.is_empty(),
            "resolved request leaves pending map"
        );
        assert_eq!(s.resolved_permissions.len(), 1);
        let r = &s.resolved_permissions[0];
        assert_eq!(r.request_id, "perm1");
        assert_eq!(r.resolution, PermissionResolution::Resolved);
        assert_eq!(r.option_id.as_deref(), Some("allow"));
        assert_eq!(r.outcome.as_deref(), Some("approved"));
        assert_eq!(r.resolved_by.as_deref(), Some("user"));
    }

    // permission.requested -> cancelled
    send(
        &mut state,
        json!({"type": "permission.requested", "request": {"requestId": "perm2", "title": "Allow?"}}),
    );
    assert_eq!(session(&state, sid).permissions.len(), 1);
    let changes = send(
        &mut state,
        json!({"type": "permission.cancelled", "requestId": "perm2", "reason": "timeout"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::PermissionCancelled { request_id, reason: Some(reason), .. }]
            if request_id == "perm2" && reason == "timeout"
    ));
    {
        let s = session(&state, sid);
        assert!(s.permissions.is_empty());
        assert_eq!(s.resolved_permissions.len(), 2);
        let r = &s.resolved_permissions[1];
        assert_eq!(r.resolution, PermissionResolution::Cancelled);
        assert_eq!(r.reason.as_deref(), Some("timeout"));
    }

    // question.requested -> resolved
    send(
        &mut state,
        json!({
            "type": "question.requested",
            "question": {"requestId": "q1", "prompt": "which?", "fields": {"choice": ["a", "b"]}}
        }),
    );
    assert!(session(&state, sid).questions.contains_key("q1"));
    let changes = send(
        &mut state,
        json!({"type": "question.resolved", "requestId": "q1", "answers": {"choice": "a"}}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::QuestionResolved { request_id, .. }] if request_id == "q1"
    ));
    {
        let s = session(&state, sid);
        assert!(s.questions.is_empty());
        assert_eq!(s.resolved_questions.len(), 1);
        assert_eq!(
            s.resolved_questions[0].answers,
            Some(json!({"choice": "a"}))
        );
    }
    // question.requested -> cancelled
    send(
        &mut state,
        json!({"type": "question.requested", "question": {"requestId": "q2", "prompt": "?"}}),
    );
    let changes = send(
        &mut state,
        json!({"type": "question.cancelled", "requestId": "q2", "reason": "skip"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::QuestionCancelled { request_id, .. }] if request_id == "q2"
    ));
    assert_eq!(
        session(&state, sid).resolved_questions[1].resolution,
        QuestionResolution::Cancelled
    );

    // usage.updated / round_summary / rate_limit
    send(
        &mut state,
        json!({
            "type": "usage.updated",
            "usage": {
                "inputTokens": 100,
                "outputTokens": 50,
                "totalTokens": 150,
                "model": "glm-5.4"
            }
        }),
    );
    {
        let usage = session(&state, sid).usage.as_ref().unwrap();
        assert_eq!(usage.input_tokens, 100);
        assert_eq!(usage.output_tokens, 50);
        assert_eq!(usage.total_tokens, Some(150));
        assert_eq!(usage.model.as_deref(), Some("glm-5.4"));
    }
    send(
        &mut state,
        json!({"type": "usage.round_summary", "summary": {"round": 1}}),
    );
    send(
        &mut state,
        json!({"type": "usage.rate_limit", "info": {"limit": 1000, "remaining": 900}}),
    );
    {
        let s = session(&state, sid);
        assert_eq!(s.usage_round_summaries.len(), 1);
        assert_eq!(s.rate_limit, Some(json!({"limit": 1000, "remaining": 900})));
    }

    // error.occurred / retry / resolved
    let changes = send(
        &mut state,
        json!({
            "type": "error.occurred",
            "error": {"id": "err1", "kind": "rate_limit", "message": "slow down", "code": "429", "retryable": true}
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::ErrorOccurred { error_id, kind, .. }]
            if error_id == "err1" && kind == "rate_limit"
    ));
    let changes = send(
        &mut state,
        json!({"type": "error.retry", "attempt": 1, "maxAttempts": 3, "retryAfterMs": 2000}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::ErrorRetry { error_id: Some(id), attempt: Some(1), max_attempts: Some(3), retry_after_ms: Some(2000), .. }]
            if id == "err1"
    ));
    {
        let entry = &session(&state, sid).errors[0];
        assert_eq!(entry.error.id, "err1");
        assert!(!entry.resolved);
        let retry = entry.retry.as_ref().expect("retry info attached");
        assert_eq!(retry.attempt, Some(1));
        assert_eq!(retry.max_attempts, Some(3));
        assert_eq!(retry.retry_after_ms, Some(2000));
    }
    let changes = send(
        &mut state,
        json!({"type": "error.resolved", "errorId": "err1"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::ErrorResolved { error_id: Some(id), .. }] if id == "err1"
    ));
    assert!(session(&state, sid).errors[0].resolved);

    // notice
    let changes = send(
        &mut state,
        json!({
            "type": "notice",
            "severity": "warning",
            "title": "Heads up",
            "description": "desc",
            "message": "msg"
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::Notice { notice, .. }]
            if notice.severity.as_deref() == Some("warning")
                && notice.title.as_deref() == Some("Heads up")
                && notice.message.as_deref() == Some("msg")
    ));
    let s = session(&state, sid);
    assert_eq!(s.notices.len(), 1);
    assert_eq!(s.notices[0].description.as_deref(), Some("desc"));

    // context.compaction.*
    send(
        &mut state,
        json!({"type": "context.compaction.started", "compactionId": "c1", "trigger": "auto"}),
    );
    send(
        &mut state,
        json!({"type": "context.compaction.summary", "compactionId": "c1", "summary": "summary text"}),
    );
    let changes = send(
        &mut state,
        json!({
            "type": "context.compaction.completed",
            "compactionId": "c1",
            "tokensBefore": 10000,
            "tokensAfter": 2000
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::CompactionChanged { status, .. }] if status == "completed"
    ));
    {
        let c = &session(&state, sid).compactions[0];
        assert_eq!(c.id, "c1");
        assert_eq!(c.status, "completed");
        assert_eq!(c.trigger.as_deref(), Some("auto"));
        assert_eq!(c.summary.as_deref(), Some("summary text"));
        assert_eq!(c.tokens_before, Some(10000));
        assert_eq!(c.tokens_after, Some(2000));
        assert!(c.started_at.is_some());
        assert!(c.completed_at.is_some());
    }
    send(
        &mut state,
        json!({"type": "context.compaction.started", "compactionId": "c2"}),
    );
    let changes = send(
        &mut state,
        json!({"type": "context.compaction.failed", "compactionId": "c2", "error": "oom"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::CompactionChanged { status, .. }] if status == "failed"
    ));
    {
        let s = session(&state, sid);
        assert_eq!(s.compactions.len(), 2);
        assert_eq!(s.compactions[1].status, "failed");
        assert_eq!(s.compactions[1].error.as_deref(), Some("oom"));
    }

    // artifacts
    send(
        &mut state,
        json!({"type": "artifact.image", "imageId": "img1", "fileName": "a.png", "mimeType": "image/png"}),
    );
    send(
        &mut state,
        json!({"type": "artifact.diff", "callId": "call_1", "path": "a.rs", "diff": "@@ -1 +1 @@"}),
    );
    {
        let s = session(&state, sid);
        assert_eq!(s.images.len(), 1);
        assert_eq!(s.images[0].image_id, "img1");
        assert_eq!(s.diffs.len(), 1);
        assert_eq!(s.diffs[0].path.as_deref(), Some("a.rs"));
        assert_eq!(s.diffs[0].call_id.as_deref(), Some("call_1"));
    }

    // prompts: queued -> consumed -> delivery_verified (plus user message)
    let changes = send(
        &mut state,
        json!({"type": "prompt.queued", "clientMessageId": "cm1", "localId": "l1", "text": "hello there"}),
    );
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::PromptUpdated { key, status: PromptStatus::Queued, .. } if key == "cm1"
    )));
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::UserMessage { item_id, text, .. } if item_id == "cm1" && text == "hello there"
    )));
    {
        let s = session(&state, sid);
        let p = &s.prompts["cm1"];
        assert_eq!(p.status, PromptStatus::Queued);
        assert_eq!(p.text.as_deref(), Some("hello there"));
        assert_eq!(p.local_id.as_deref(), Some("l1"));
        let user_msg = s
            .messages
            .iter()
            .find(|m| m.id == "cm1")
            .expect("user message");
        assert_eq!(user_msg.role, MessageRole::User);
        assert_eq!(user_msg.text, "hello there");
    }
    send(
        &mut state,
        json!({"type": "prompt.consumed", "clientMessageId": "cm1"}),
    );
    assert_eq!(
        session(&state, sid).prompts["cm1"].status,
        PromptStatus::Consumed
    );
    let changes = send(
        &mut state,
        json!({"type": "prompt.delivery_verified", "clientMessageId": "cm1", "verdict": "ok"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::PromptUpdated {
            status: PromptStatus::DeliveryVerified,
            ..
        }]
    ));
    {
        let p = &session(&state, sid).prompts["cm1"];
        assert_eq!(p.status, PromptStatus::DeliveryVerified);
        assert_eq!(p.verdict.as_deref(), Some("ok"));
    }

    // prompts: queued -> steered; queued -> indeterminate -> requeued -> cancelled
    send(
        &mut state,
        json!({"type": "prompt.queued", "clientMessageId": "cm2", "text": "second"}),
    );
    let changes = send(
        &mut state,
        json!({"type": "prompt.steered", "clientMessageId": "cm2"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::PromptUpdated {
            status: PromptStatus::Steered,
            ..
        }]
    ));
    assert_eq!(
        session(&state, sid).prompts["cm2"].status,
        PromptStatus::Steered
    );

    send(
        &mut state,
        json!({"type": "prompt.queued", "clientMessageId": "cm3", "text": "third"}),
    );
    send(
        &mut state,
        json!({"type": "prompt.indeterminate", "clientMessageId": "cm3", "reason": "lost"}),
    );
    assert_eq!(
        session(&state, sid).prompts["cm3"].status,
        PromptStatus::Indeterminate
    );
    send(
        &mut state,
        json!({"type": "prompt.requeued", "clientMessageId": "cm3", "reason": "retry"}),
    );
    assert_eq!(
        session(&state, sid).prompts["cm3"].status,
        PromptStatus::Requeued
    );
    let changes = send(
        &mut state,
        json!({"type": "prompt.cancelled", "clientMessageId": "cm3", "reason": "user"}),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::PromptUpdated {
            status: PromptStatus::Cancelled,
            ..
        }]
    ));
    let p = &session(&state, sid).prompts["cm3"];
    assert_eq!(p.status, PromptStatus::Cancelled);
    assert_eq!(p.reason.as_deref(), Some("user"));

    // prompt.wait_changed: the legacy `queue` alias decodes to `dispatching`,
    // and the full queuedWait fields flow into the state (PR-P1).
    let changes = send(
        &mut state,
        json!({
            "type": "prompt.wait_changed", "sessionId": sid, "waiting": true,
            "reason": "queue", "since": 1_000, "attempts": 2
        }),
    );
    assert!(matches!(
        changes.as_slice(),
        [StateChange::WaitChanged { waiting: true, reason: Some(reason), .. }]
            if *reason == berry_protocol::PromptWaitReason::Dispatching
    ));
    let waiting = session(&state, sid).waiting.as_ref().unwrap();
    assert!(waiting.waiting);
    assert_eq!(
        waiting.reason,
        Some(berry_protocol::PromptWaitReason::Dispatching)
    );
    assert_eq!(waiting.since, Some(1_000));
    assert_eq!(waiting.attempts, Some(2));

    // Canonical legacy values and the turn fields.
    send(
        &mut state,
        json!({
            "type": "prompt.wait_changed", "sessionId": sid, "waiting": true,
            "reason": "agent_turn", "since": 2_000, "turnStartedAt": 2_100,
            "lastProgressAt": 2_200
        }),
    );
    let waiting = session(&state, sid).waiting.as_ref().unwrap();
    assert_eq!(
        waiting.reason,
        Some(berry_protocol::PromptWaitReason::AgentTurn)
    );
    assert_eq!(waiting.turn_started_at, Some(2_100));
    assert_eq!(waiting.last_progress_at, Some(2_200));
}

// ---------------------------------------------------------------------------
// f) epoch changes, seq regression / duplicates / gaps, unknown payloads
// ---------------------------------------------------------------------------

#[test]
fn epoch_change_resets_volatile_state_and_reseats_cursor() {
    let mut state = ClientState::default();
    let sid = "sess_epoch";

    // First event arrives with epoch 1 (session starts at epoch 0) -> reset.
    let ev1 = make_event(
        sid,
        "e1",
        1,
        1,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": 0,
            "delta": "abc"
        }),
    );
    let changes = apply_event(&mut state, &ev1);
    assert!(matches!(
        changes.first(),
        Some(StateChange::SessionReset { epoch: 1, .. })
    ));

    let ev2 = make_event(
        sid,
        "e2",
        1,
        2,
        json!({"type": "tool.started", "tool": {"callId": "c1", "name": "Read"}}),
    );
    apply_event(&mut state, &ev2);

    let ev3 = make_event(
        sid,
        "e3",
        1,
        3,
        json!({
            "type": "message.settled",
            "stream": {"streamId": "s1", "kind": "text"},
            "itemId": "m1",
            "finalText": "abc"
        }),
    );
    apply_event(&mut state, &ev3);
    {
        let s = session(&state, sid);
        assert_eq!(s.epoch, 1);
        assert_eq!(s.cursor, Some(EventCursor::new(1, 3)));
        assert_eq!(s.last_seq, 3);
        assert_eq!(s.messages.len(), 1);
        assert_eq!(s.tools.len(), 1);
        assert!(!s.needs_resync);
    }

    // seq regression with a new eventId (<= cursor.seq) -> ignored.
    let regress = make_event(
        sid,
        "e_seq_regress",
        1,
        2,
        json!({"type": "notice", "title": "should be ignored"}),
    );
    assert!(apply_event(&mut state, &regress).is_empty());
    assert!(session(&state, sid).notices.is_empty());
    assert_eq!(session(&state, sid).cursor, Some(EventCursor::new(1, 3)));

    let zero_seq = make_event(
        sid,
        "e_seq_zero",
        1,
        0,
        json!({"type": "notice", "title": "also ignored"}),
    );
    assert!(apply_event(&mut state, &zero_seq).is_empty());

    // stale epoch (< current) -> ignored even with a high seq.
    let stale = make_event(
        sid,
        "e_stale",
        0,
        99,
        json!({"type": "notice", "title": "stale epoch"}),
    );
    assert!(apply_event(&mut state, &stale).is_empty());
    assert_eq!(session(&state, sid).epoch, 1);
    assert_eq!(session(&state, sid).cursor, Some(EventCursor::new(1, 3)));

    // Same eventId as an already-seen event -> ignored even with a higher seq.
    let mut seen_dup = ev3.clone();
    seen_dup.seq = Some(50);
    assert!(apply_event(&mut state, &seen_dup).is_empty());
    assert_eq!(session(&state, sid).cursor, Some(EventCursor::new(1, 3)));

    // seq gap (3 -> 5): applied, cursor moves, NeedsResync flagged.
    let gap = make_event(
        sid,
        "e_gap",
        1,
        5,
        json!({"type": "notice", "title": "after gap"}),
    );
    let changes = apply_event(&mut state, &gap);
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::NeedsResync { reason, .. } if reason.starts_with("seq_gap:")
    )));
    {
        let s = session(&state, sid);
        assert_eq!(s.cursor, Some(EventCursor::new(1, 5)));
        assert_eq!(s.last_seq, 5);
        assert!(s.needs_resync);
        assert!(
            s.resync_reason
                .as_deref()
                .unwrap_or("")
                .starts_with("seq_gap:")
        );
        assert_eq!(s.notices.len(), 1);
    }

    // New epoch (2 > 1): volatile state is reset, metadata/cursor reseated.
    let new_epoch = make_event(
        sid,
        "e_epoch2_1",
        2,
        1,
        json!({"type": "notice", "title": "fresh epoch"}),
    );
    let changes = apply_event(&mut state, &new_epoch);
    assert!(matches!(
        changes.first(),
        Some(StateChange::SessionReset { epoch: 2, .. })
    ));
    {
        let s = session(&state, sid);
        assert_eq!(s.epoch, 2);
        assert_eq!(s.cursor, Some(EventCursor::new(2, 1)));
        assert_eq!(s.last_seq, 1);
        assert!(s.messages.is_empty(), "messages reset on epoch change");
        assert!(s.streams.is_empty(), "streams reset on epoch change");
        assert!(s.tools.is_empty(), "tools reset on epoch change");
        assert!(s.tools_order.is_empty());
        assert!(s.notices.len() == 1 && s.notices[0].title.as_deref() == Some("fresh epoch"));
        assert!(s.active_turn.is_none());
        assert!(!s.needs_resync, "epoch reset clears the resync flag");
        assert!(s.resync_reason.is_none());
    }

    // The same eventId may be applied again after an epoch reset.
    let replay_same_id = make_event(
        sid,
        "e_epoch2_1",
        2,
        1,
        json!({"type": "notice", "title": "fresh epoch"}),
    );
    let changes = apply_event(&mut state, &replay_same_id);
    // Same seq inside epoch 2 -> treated as duplicate position (ignored).
    assert!(changes.is_empty());
    assert_eq!(session(&state, sid).notices.len(), 1);
}

#[test]
fn events_without_epoch_or_seq_apply_without_moving_cursor() {
    let mut state = ClientState::default();
    let sid = "sess_producer";

    // Producer-shaped event (no epoch/seq): applied, cursor untouched.
    let producer: BerryEvent = serde_json::from_value(json!({
        "eventId": "evt_prod_1",
        "sessionId": sid,
        "payload": {"type": "notice", "title": "producer notice"}
    }))
    .unwrap();
    let changes = apply_event(&mut state, &producer);
    assert!(matches!(
        changes.as_slice(),
        [StateChange::Notice { notice, .. }] if notice.title.as_deref() == Some("producer notice")
    ));
    {
        let s = session(&state, sid);
        assert_eq!(s.cursor, None);
        assert_eq!(s.last_seq, 0);
        assert_eq!(s.notices.len(), 1);
    }

    // Hub-shaped events still establish the cursor afterwards.
    let hub_ev = make_event(
        sid,
        "evt_hub_1",
        0,
        1,
        json!({"type": "notice", "title": "hub notice"}),
    );
    apply_event(&mut state, &hub_ev);
    let s = session(&state, sid);
    assert_eq!(s.cursor, Some(EventCursor::new(0, 1)));
    assert_eq!(s.last_seq, 1);
    assert_eq!(s.notices.len(), 2);
    // Duplicate producer event (same eventId) ignored by seen set.
    assert!(apply_event(&mut state, &producer).is_empty());
    assert_eq!(session(&state, sid).notices.len(), 2);
}

#[test]
fn unknown_payload_is_ignored_but_advances_cursor() {
    let mut state = ClientState::default();
    let sid = "sess_unknown";
    // Fresh session is at epoch 0, so use epoch 0 to avoid the epoch reset change.
    let ev = make_event(sid, "evt_u1", 0, 1, json!({"type": "future.thing", "x": 1}));
    assert_eq!(ev.event_type(), "unknown");
    let changes = apply_event(&mut state, &ev);
    assert!(changes.is_empty(), "unknown payload produces no changes");
    let s = session(&state, sid);
    assert_eq!(s.cursor, Some(EventCursor::new(0, 1)));
    assert_eq!(s.last_seq, 1);
    assert!(s.seen_event_ids.contains("evt_u1"));

    // Next event after the unknown one applies normally and sees a contiguous seq.
    let next = make_event(
        sid,
        "evt_u2",
        0,
        2,
        json!({"type": "notice", "title": "after unknown"}),
    );
    let changes = apply_event(&mut state, &next);
    assert!(matches!(changes.as_slice(), [StateChange::Notice { .. }]));
    assert!(!session(&state, sid).needs_resync);
    assert_eq!(session(&state, sid).cursor, Some(EventCursor::new(0, 2)));
}

// ---------------------------------------------------------------------------
// session metadata + local user messages
// ---------------------------------------------------------------------------

#[test]
fn session_metadata_events_update_title_state_and_mode() {
    let mut state = ClientState::default();
    let sid = "sess_meta";
    let mut seq = 0i64;
    let mut send = |state: &mut ClientState, payload: Value| {
        seq += 1;
        apply_event(
            state,
            &make_event(sid, &format!("evt_meta_{seq}"), 1, seq, payload),
        )
    };
    send(
        &mut state,
        json!({"type": "session.title.changed", "title": "My session"}),
    );
    send(
        &mut state,
        json!({"type": "session.state.changed", "state": "running"}),
    );
    send(
        &mut state,
        json!({
            "type": "session.mode.changed",
            "mode": "plan",
            "permissionMode": "ask",
            "interactionMode": "interactive"
        }),
    );
    let s = session(&state, sid);
    assert_eq!(s.title.as_deref(), Some("My session"));
    assert_eq!(s.state.as_deref(), Some("running"));
    let mode = s.mode.as_ref().unwrap();
    assert_eq!(mode.mode.as_deref(), Some("plan"));
    assert_eq!(mode.permission_mode.as_deref(), Some("ask"));
    assert_eq!(mode.interaction_mode.as_deref(), Some("interactive"));

    // Partial mode update keeps existing fields.
    send(
        &mut state,
        json!({"type": "session.mode.changed", "mode": "act"}),
    );
    let mode = session(&state, sid).mode.as_ref().unwrap();
    assert_eq!(mode.mode.as_deref(), Some("act"));
    assert_eq!(mode.permission_mode.as_deref(), Some("ask"));

    // Title survives an epoch bump (session metadata is not volatile).
    let new_epoch = make_event(
        sid,
        "evt_meta_epoch",
        2,
        1,
        json!({"type": "notice", "title": "x"}),
    );
    apply_event(&mut state, &new_epoch);
    let s = session(&state, sid);
    assert_eq!(s.title.as_deref(), Some("My session"));
    assert_eq!(s.state.as_deref(), Some("running"));
}

#[test]
fn local_user_message_is_upserted_by_local_id() {
    let mut state = ClientState::default();
    let sid = "sess_user";
    let changes = append_local_user_message(&mut state, sid, "cm_local", "Hi there");
    assert!(matches!(
        changes.as_slice(),
        [StateChange::UserMessage { item_id, text, .. }]
            if item_id == "cm_local" && text == "Hi there"
    ));
    let s = session(&state, sid);
    assert_eq!(s.messages.len(), 1);
    assert_eq!(s.messages[0].id, "cm_local");
    assert_eq!(s.messages[0].role, MessageRole::User);
    assert_eq!(s.messages[0].local_id.as_deref(), Some("cm_local"));
    assert_eq!(s.messages[0].text, "Hi there");

    // Same text again -> no changes, no duplicate.
    assert!(append_local_user_message(&mut state, sid, "cm_local", "Hi there").is_empty());
    assert_eq!(session(&state, sid).messages.len(), 1);

    // Edited text updates in place.
    let changes = append_local_user_message(&mut state, sid, "cm_local", "Hi there!");
    assert!(matches!(
        changes.as_slice(),
        [StateChange::UserMessage { item_id, text, .. }]
            if item_id == "cm_local" && text == "Hi there!"
    ));
    let s = session(&state, sid);
    assert_eq!(s.messages.len(), 1);
    assert_eq!(s.messages[0].text, "Hi there!");

    // prompt.queued with the same clientMessageId does not duplicate the user row.
    let ev = make_event(
        sid,
        "evt_pq",
        0,
        1,
        json!({"type": "prompt.queued", "clientMessageId": "cm_local", "text": "Hi there!"}),
    );
    let changes = apply_event(&mut state, &ev);
    assert!(
        changes
            .iter()
            .all(|c| !matches!(c, StateChange::UserMessage { .. }))
    );
    assert_eq!(session(&state, sid).messages.len(), 1);
}

// ---------------------------------------------------------------------------
// g) snapshot_required / reset_for_resync / apply_snapshot
// ---------------------------------------------------------------------------

#[test]
fn snapshot_required_flags_session_and_apply_snapshot_reseeds_it() {
    let mut state = ClientState::default();
    let sid = "sess_g";

    let ev = make_event(
        sid,
        "evt_g1",
        1,
        1,
        json!({"type": "tool.started", "tool": {"callId": "c1", "name": "Read"}}),
    );
    apply_event(&mut state, &ev);

    let changes = handle_snapshot_required(&mut state, sid, "epoch_changed");
    assert_eq!(
        changes,
        vec![StateChange::NeedsResync {
            session_id: sid.to_string(),
            reason: "epoch_changed".to_string(),
        }]
    );
    {
        let s = session(&state, sid);
        assert!(s.needs_resync);
        assert_eq!(s.resync_reason.as_deref(), Some("epoch_changed"));
        // Existing state is preserved until snapshot/reset.
        assert_eq!(s.tools.len(), 1);
    }

    // Unknown session is created and flagged.
    let changes = handle_snapshot_required(&mut state, "sess_new", "cursor_out_of_range");
    assert_eq!(changes.len(), 1);
    assert!(state.sessions.contains_key("sess_new"));
    assert!(state.sessions["sess_new"].needs_resync);
    assert_eq!(
        state.sessions["sess_new"].resync_reason.as_deref(),
        Some("cursor_out_of_range")
    );

    // apply_snapshot replaces state and clears the resync flag.
    let snapshot = SessionSnapshot {
        session_id: sid.to_string(),
        epoch: 7,
        cursor: Some(EventCursor::new(7, 42)),
        last_seq: 42,
        title: Some("Snapped".to_string()),
        state: Some("idle".to_string()),
        messages: vec![TimelineMessage {
            id: "m_snap".to_string(),
            role: MessageRole::Assistant,
            kind: MessageKind::Message,
            text: "from snapshot".to_string(),
            turn_id: Some("t1".to_string()),
            seq: Some(40),
            timestamp: Some(5),
            stream_id: None,
            local_id: None,
            origin: None,
        }],
        tools: vec![berry_protocol::ToolCallRecord {
            call_id: "c_snap".to_string(),
            name: Some("Read".to_string()),
            ..Default::default()
        }],
        pending_permissions: vec![berry_protocol::PermissionRequestRecord {
            request_id: "perm_snap".to_string(),
            title: Some("Allow?".to_string()),
            ..Default::default()
        }],
        goal: Some(berry_protocol::GoalRecord {
            goal_id: "g_snap".to_string(),
            objective: "snap objective".to_string(),
            status: GoalStatus::Active,
            ..Default::default()
        }),
        background: vec![berry_protocol::BackgroundTaskRecord {
            task_id: "bt_snap".to_string(),
            status: "running".to_string(),
            ..Default::default()
        }],
        ..Default::default()
    };
    let changes = apply_snapshot(&mut state, &snapshot);
    assert_eq!(
        changes,
        vec![StateChange::SnapshotApplied {
            session_id: sid.to_string(),
            epoch: 7,
            cursor: Some(EventCursor::new(7, 42)),
        }]
    );
    {
        let s = session(&state, sid);
        assert_eq!(s.epoch, 7);
        assert_eq!(s.cursor, Some(EventCursor::new(7, 42)));
        assert_eq!(s.last_seq, 42);
        assert_eq!(s.title.as_deref(), Some("Snapped"));
        assert!(!s.needs_resync);
        assert!(s.resync_reason.is_none());
        assert_eq!(s.messages.len(), 1);
        assert_eq!(s.messages[0].text, "from snapshot");
        assert_eq!(s.tools_order, vec!["c_snap".to_string()]);
        assert!(s.permissions.contains_key("perm_snap"));
        assert_eq!(s.goal.as_ref().unwrap().goal_id, "g_snap");
        assert!(s.background.contains_key("bt_snap"));
    }

    // Events resume after the snapshot cursor.
    let next = make_event(
        sid,
        "evt_g2",
        7,
        43,
        json!({"type": "notice", "title": "after snap"}),
    );
    let changes = apply_event(&mut state, &next);
    assert!(matches!(changes.as_slice(), [StateChange::Notice { .. }]));
    let s = session(&state, sid);
    assert!(!s.needs_resync);
    assert_eq!(s.cursor, Some(EventCursor::new(7, 43)));
    assert_eq!(s.notices.len(), 1);
}

#[test]
fn reset_session_for_resync_clears_derived_state_and_cursor() {
    let mut state = ClientState::default();
    let sid = "sess_reset";
    apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_rs1",
            1,
            1,
            json!({
                "type": "message.delta",
                "stream": {"streamId": "s1", "kind": "text"},
                "offset": 0,
                "delta": "abc"
            }),
        ),
    );
    apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_rs2",
            1,
            2,
            json!({"type": "tool.started", "tool": {"callId": "c1", "name": "Read"}}),
        ),
    );
    apply_event(
        &mut state,
        &make_event(
            sid,
            "evt_rs3",
            1,
            3,
            json!({"type": "goal.updated", "goal": {"goalId": "g1", "objective": "o", "status": "active"}}),
        ),
    );

    let changes = reset_session_for_resync(&mut state, sid, "manual_refetch");
    assert_eq!(
        changes,
        vec![StateChange::NeedsResync {
            session_id: sid.to_string(),
            reason: "manual_refetch".to_string(),
        }]
    );
    let s = session(&state, sid);
    assert!(s.needs_resync);
    assert_eq!(s.resync_reason.as_deref(), Some("manual_refetch"));
    assert_eq!(s.epoch, 0);
    assert!(s.cursor.is_none());
    assert_eq!(s.last_seq, 0);
    assert!(s.messages.is_empty());
    assert!(s.streams.is_empty());
    assert!(s.tools.is_empty());
    assert!(s.goal.is_none());
    assert!(s.seen_event_ids.is_empty());

    // A fresh snapshot clears the flag again.
    let snapshot = SessionSnapshot {
        session_id: sid.to_string(),
        epoch: 3,
        cursor: Some(EventCursor::new(3, 0)),
        last_seq: 0,
        ..Default::default()
    };
    apply_snapshot(&mut state, &snapshot);
    assert!(!session(&state, sid).needs_resync);
}

// ---------------------------------------------------------------------------
// h) SessionView / ClientSnapshot / ClientState serde roundtrips
// ---------------------------------------------------------------------------

#[test]
fn client_snapshot_serializes_with_camel_case_and_roundtrips() {
    let mut state = ClientState::default();
    let sid = "sess_snap";

    let events = vec![
        make_turn_event(
            sid,
            "evt_snap_1",
            1,
            1,
            "turn_1",
            json!({
                "type": "message.settled",
                "stream": {"streamId": "s1", "kind": "text"},
                "itemId": "m1",
                "finalText": "Hello world"
            }),
        ),
        make_turn_event(
            sid,
            "evt_snap_2",
            1,
            2,
            "turn_1",
            json!({
                "type": "tool.started",
                "tool": {"callId": "call_1", "name": "Read", "kind": "read", "status": "in_progress"}
            }),
        ),
        make_turn_event(
            sid,
            "evt_snap_3",
            1,
            3,
            "turn_1",
            json!({
                "type": "permission.requested",
                "request": {"requestId": "perm1", "title": "Allow?", "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}]}
            }),
        ),
        make_turn_event(
            sid,
            "evt_snap_4",
            1,
            4,
            "turn_1",
            json!({"type": "plan.updated", "plan": {"planId": "p1", "entries": [{"content": "step"}]}}),
        ),
        make_turn_event(
            sid,
            "evt_snap_5",
            1,
            5,
            "turn_1",
            json!({"type": "goal.updated", "goal": {"goalId": "g1", "objective": "ship", "status": "active"}}),
        ),
        make_turn_event(
            sid,
            "evt_snap_6",
            1,
            6,
            "turn_1",
            json!({"type": "workflow.started", "workflow": {"workflowId": "w1", "name": "flow", "status": "running"}}),
        ),
        make_turn_event(
            sid,
            "evt_snap_7",
            1,
            7,
            "turn_1",
            json!({"type": "background.started", "task": {"taskId": "bt1", "kind": "command", "status": "running"}}),
        ),
        make_turn_event(
            sid,
            "evt_snap_8",
            1,
            8,
            "turn_1",
            json!({"type": "subagent.started", "subagent": {"agentId": "sa1", "status": "running"}}),
        ),
        make_turn_event(
            sid,
            "evt_snap_9",
            1,
            9,
            "turn_1",
            json!({"type": "usage.updated", "usage": {"inputTokens": 10, "outputTokens": 5, "model": "glm-5.4"}}),
        ),
        make_turn_event(
            sid,
            "evt_snap_10",
            1,
            10,
            "turn_1",
            json!({"type": "error.occurred", "error": {"id": "e1", "kind": "provider_error", "message": "oops"}}),
        ),
        make_turn_event(
            sid,
            "evt_snap_11",
            1,
            11,
            "turn_1",
            json!({"type": "notice", "severity": "info", "title": "Note"}),
        ),
        make_turn_event(
            sid,
            "evt_snap_12",
            1,
            12,
            "turn_1",
            json!({"type": "message.delta", "stream": {"streamId": "s_live", "kind": "text"}, "offset": 0, "delta": "partial"}),
        ),
        make_turn_event(
            sid,
            "evt_snap_13",
            1,
            13,
            "turn_1",
            json!({"type": "turn.started", "trigger": "user_prompt", "model": "glm-5.4"}),
        ),
        make_turn_event(
            sid,
            "evt_snap_14",
            1,
            14,
            "turn_1",
            json!({"type": "session.title.changed", "title": "Snapshot Test"}),
        ),
    ];
    for event in &events {
        apply_event(&mut state, event);
    }
    handle_snapshot_required(&mut state, sid, "test_reason");

    let snapshot = state.snapshot();
    assert_eq!(snapshot.sessions.len(), 1);
    let view = &snapshot.sessions[0];

    assert_eq!(view.session_id, sid);
    assert_eq!(view.epoch, 1);
    assert_eq!(view.cursor, Some(EventCursor::new(1, 14)));
    assert!(view.needs_resync);
    assert_eq!(view.resync_reason.as_deref(), Some("test_reason"));
    assert_eq!(view.title.as_deref(), Some("Snapshot Test"));
    assert_eq!(view.messages.len(), 1);
    assert_eq!(view.messages[0].text, "Hello world");
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].stream_id, "s_live");
    assert_eq!(view.streams[0].text, "partial");
    assert_eq!(view.tools.len(), 1);
    assert_eq!(view.tools[0].call_id, "call_1");
    assert_eq!(view.pending_permissions.len(), 1);
    assert_eq!(view.pending_permissions[0].request_id, "perm1");
    assert_eq!(view.plan.as_ref().unwrap().plan_id, "p1");
    assert_eq!(view.goal.as_ref().unwrap().goal_id, "g1");
    assert_eq!(view.workflows.len(), 1);
    assert_eq!(view.background.len(), 1);
    assert_eq!(view.subagents.len(), 1);
    assert_eq!(view.usage.as_ref().unwrap().input_tokens, 10);
    let active = view.active_turn.as_ref().expect("active turn");
    assert_eq!(active.turn_id, "turn_1");
    assert_eq!(active.trigger.as_deref(), Some("user_prompt"));
    assert_eq!(view.errors.len(), 1);
    assert_eq!(view.notices.len(), 1);

    // Wire shape is camelCase.
    let value = serde_json::to_value(&snapshot).unwrap();
    let session_json = &value["sessions"][0];
    assert_eq!(session_json["sessionId"], sid);
    assert_eq!(session_json["needsResync"], true);
    assert_eq!(session_json["resyncReason"], "test_reason");
    assert_eq!(session_json["cursor"]["epoch"], 1);
    assert_eq!(session_json["cursor"]["seq"], 14);
    assert_eq!(session_json["pendingPermissions"][0]["requestId"], "perm1");
    assert_eq!(session_json["activeTurn"]["turnId"], "turn_1");
    assert_eq!(session_json["messages"][0]["kind"], "message");
    assert_eq!(session_json["streams"][0]["streamId"], "s_live");
    assert_eq!(value["connection"]["status"], "disconnected");

    // ClientSnapshot roundtrip: serialize -> deserialize -> serialize is identical.
    let json_text = serde_json::to_string(&snapshot).unwrap();
    let decoded: ClientSnapshot = serde_json::from_str(&json_text).expect("snapshot decodes");
    let re_value = serde_json::to_value(&decoded).unwrap();
    assert_eq!(value, re_value);

    // SessionView roundtrip too.
    let view_json = serde_json::to_string(view).unwrap();
    let decoded_view: SessionView = serde_json::from_str(&view_json).unwrap();
    assert_eq!(
        serde_json::to_value(view).unwrap(),
        serde_json::to_value(&decoded_view).unwrap()
    );

    // Whole ClientState roundtrips as well (storage payload).
    let state_json = serde_json::to_string(&state).unwrap();
    let decoded_state: ClientState = serde_json::from_str(&state_json).unwrap();
    assert_eq!(
        serde_json::to_value(state.snapshot()).unwrap(),
        serde_json::to_value(decoded_state.snapshot()).unwrap()
    );

    // Extracted session_view matches snapshot entry.
    let extracted = state.session_view(sid).unwrap();
    assert_eq!(
        serde_json::to_value(&extracted).unwrap(),
        serde_json::to_value(view).unwrap()
    );
}

#[test]
fn state_change_serde_is_internally_tagged_and_roundtrips() {
    let mut state = ClientState::default();
    let ev = make_event(
        "sess_sc",
        "evt_sc1",
        1,
        1,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": 0,
            "delta": "hi"
        }),
    );
    let changes = apply_event(&mut state, &ev);
    let delta = changes
        .iter()
        .find(|c| matches!(c, StateChange::StreamDelta { .. }))
        .expect("stream delta change");
    let value = serde_json::to_value(delta).unwrap();
    assert_eq!(value["type"], "stream_delta");
    assert_eq!(value["sessionId"], "sess_sc");
    assert_eq!(value["streamId"], "s1");
    assert_eq!(value["offset"], 2);
    assert_eq!(value["delta"], "hi");
    let decoded: StateChange = serde_json::from_value(value).unwrap();
    assert_eq!(&decoded, delta);
}

#[test]
fn live_settle_does_not_replace_replayed_history_with_same_item_id() {
    let mut state = ClientState::default();
    let sid = "sess_fork_like";

    // Copied fork history: replayed settled with item m1 / turn_1 / seq 3.
    let mut replay = make_turn_event(
        sid,
        "evt_fork_hist",
        0,
        3,
        "turn_1",
        json!({
            "type": "message.settled",
            "stream": {"streamId": "msg-turn_1", "kind": "text"},
            "itemId": "msg-turn_1",
            "finalText": "historical answer"
        }),
    );
    replay.origin = Some(berry_protocol::Origin::Replay);
    apply_event(&mut state, &replay);

    // New live turn in the forked session reuses the agent-side turn_1 id.
    let mut live = make_turn_event(
        sid,
        "evt_fork_live",
        0,
        9,
        "turn_1",
        json!({
            "type": "message.settled",
            "stream": {"streamId": "msg-turn_1", "kind": "text"},
            "itemId": "msg-turn_1",
            "finalText": "brand new answer"
        }),
    );
    live.origin = Some(berry_protocol::Origin::Live);
    apply_event(&mut state, &live);

    let s = session(&state, sid);
    assert_eq!(
        s.messages.len(),
        2,
        "live settle must append, not replace replayed history"
    );
    let texts: Vec<&str> = s.messages.iter().map(|m| m.text.as_str()).collect();
    assert_eq!(texts, vec!["historical answer", "brand new answer"]);
    assert_eq!(s.messages[0].origin, Some(berry_protocol::Origin::Replay));
    assert_eq!(s.messages[1].origin, Some(berry_protocol::Origin::Live));

    // Same-origin re-settle still replaces (no duplicate).
    let mut live_again = make_turn_event(
        sid,
        "evt_fork_live2",
        0,
        10,
        "turn_1",
        json!({
            "type": "message.settled",
            "stream": {"streamId": "msg-turn_1", "kind": "text"},
            "itemId": "msg-turn_1",
            "finalText": "brand new answer (edited)"
        }),
    );
    live_again.origin = Some(berry_protocol::Origin::Live);
    apply_event(&mut state, &live_again);
    let s = session(&state, sid);
    assert_eq!(s.messages.len(), 2);
    assert_eq!(s.messages[1].text, "brand new answer (edited)");

    // A second replay settle for the same replay id still replaces history.
    let mut replay2 = replay.clone();
    replay2.event_id = "evt_fork_hist2".into();
    replay2.seq = Some(11);
    replay2.payload = serde_json::from_value(json!({
        "type": "message.settled",
        "stream": {"streamId": "msg-turn_1", "kind": "text"},
        "itemId": "msg-turn_1",
        "finalText": "historical answer v2"
    }))
    .unwrap();
    apply_event(&mut state, &replay2);
    let s = session(&state, sid);
    assert_eq!(s.messages.len(), 2);
    assert_eq!(s.messages[0].text, "historical answer v2");
}

// ---------------------------------------------------------------------------
// h) hub snapshot `state` projection (B6h) overlay
// ---------------------------------------------------------------------------

fn hub_snapshot_state_json() -> Value {
    json!({
        "state": "running",
        "mode": {"mode": null, "permissionMode": "acceptEdits", "interactionMode": "default"},
        "goal": {"goalId": "g1", "objective": "ship B6f", "status": "active", "tokensUsed": 120, "tokenBudget": 1000},
        "goalCommands": [
            {"action": "set", "objective": "ship B6f", "executedLocally": false, "timestamp": 100, "seq": 2, "eventId": "evt_gc1"},
            {"action": "show", "executedLocally": true, "timestamp": 101, "seq": 3, "eventId": "evt_gc2"}
        ],
        "plan": {"planId": "p1", "kind": "proposed_plan", "status": "proposed", "markdown": "# Plan\n- step"},
        "workflows": [{"workflowId": "wf1", "name": "flow", "status": "running", "phases": [{"index": 1, "title": "P1", "status": "in_progress"}]}],
        "background": [{"taskId": "bt1", "kind": "command", "status": "waiting", "label": "sleep", "awaited": true, "needsUserAction": true}],
        "subagents": [{"agentId": "sa1", "status": "running", "agentType": "Explore", "model": "glm-5.4", "parentAgentId": "root"}],
        "pendingPermissions": [{"requestId": "perm1", "title": "Allow?"}],
        "questions": [{"requestId": "q1", "prompt": "Pick"}],
        "usage": {"inputTokens": 10, "outputTokens": 5, "model": "glm-5.4"},
        "usageRoundSummaries": [{"round": 1, "tokens": 15}],
        "rateLimit": {"remaining": 42},
        "activeTurn": {"turnId": "turn_2", "status": "running", "model": "glm-5.4"},
        "turns": [{"turnId": "turn_1", "outcome": "completed", "status": "completed"}],
        "errors": [{"error": {"id": "e1", "kind": "provider_error", "message": "oops", "code": "E1"}, "resolved": false, "retry": {"attempt": 1, "maxAttempts": 3}, "timestamp": 100}],
        "notices": [{"id": "n1", "severity": "warning", "title": "Heads up", "message": "careful", "timestamp": 100}],
        "compactions": [{"id": "c1", "compactionId": "cmp1", "status": "completed", "summary": "condensed", "tokensBefore": 9000, "tokensAfter": 2000}],
        "prompts": [
            {"key": "cm1", "clientMessageId": "cm1", "text": "hello", "status": "queued", "timestamp": 100},
            {"key": "cm2", "status": "some_future_status"}
        ],
        "waiting": {"waiting": true, "reason": "approval", "sessionId": "sess_state"},
        "tools": [{"callId": "call_9", "name": "Read", "kind": "read", "status": "completed"}],
        "images": [{"imageId": "img1", "fileName": "a.png", "mimeType": "image/png"}],
        "diffs": [{"callId": "call_9", "path": "a.rs", "diff": "+x"}]
    })
}

#[test]
fn hub_snapshot_state_overlays_baseline_and_keeps_recent_events_timeline() {
    let mut state = ClientState::default();
    let sid = "sess_state";

    // Simulate a resync: reset, then replay one recent event (message/stream
    // timeline lives only in the event window; it is absent from `state`).
    reset_session_for_resync(&mut state, sid, "snapshot_sync");
    let recent = make_turn_event(
        sid,
        "evt_recent",
        3,
        9,
        "turn_2",
        json!({"type": "message.delta", "stream": {"streamId": "s1", "kind": "text"}, "offset": 0, "delta": "hi"}),
    );
    apply_event(&mut state, &recent);
    {
        let s = session(&state, sid);
        assert_eq!(s.streams["s1"].text, "hi");
        assert_eq!(s.cursor, Some(EventCursor::new(3, 9)));
    }

    let snapshot_state: SnapshotState =
        serde_json::from_value(hub_snapshot_state_json()).expect("state projection must decode");
    let changes = apply_snapshot_state(&mut state, sid, &snapshot_state);
    assert_eq!(
        changes,
        vec![StateChange::SnapshotApplied {
            session_id: sid.to_string(),
            epoch: 3,
            cursor: Some(EventCursor::new(3, 9)),
        }]
    );

    let view = state.session_view(sid).expect("session view");
    // Timeline from recentEvents replay is preserved.
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].text, "hi");
    // Projection fields land in the derived view.
    assert_eq!(view.state.as_deref(), Some("running"));
    let mode = view.mode.as_ref().expect("mode overlay");
    assert_eq!(mode.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(mode.interaction_mode.as_deref(), Some("default"));
    assert_eq!(mode.mode, None);
    assert_eq!(view.goal.as_ref().unwrap().objective, "ship B6f");
    assert_eq!(view.goal.as_ref().unwrap().tokens_used, Some(120));
    assert_eq!(view.goal_commands.len(), 2);
    assert_eq!(view.goal_commands[1].action, "show");
    assert_eq!(view.goal_commands[1].executed_locally, Some(true));
    assert_eq!(view.plan.as_ref().unwrap().plan_id, "p1");
    assert_eq!(
        view.plan.as_ref().unwrap().status.as_deref(),
        Some("proposed")
    );
    assert_eq!(view.workflows.len(), 1);
    assert_eq!(view.workflows[0].workflow_id, "wf1");
    assert_eq!(view.background.len(), 1);
    assert_eq!(view.background[0].needs_user_action, Some(true));
    assert_eq!(view.subagents.len(), 1);
    assert_eq!(view.subagents[0].parent_agent_id.as_deref(), Some("root"));
    assert_eq!(view.pending_permissions.len(), 1);
    assert_eq!(view.questions.len(), 1);
    assert_eq!(
        view.usage.as_ref().unwrap().model.as_deref(),
        Some("glm-5.4")
    );
    assert_eq!(view.usage_round_summaries.len(), 1);
    assert_eq!(view.rate_limit, Some(json!({"remaining": 42})));
    assert_eq!(view.active_turn.as_ref().unwrap().turn_id, "turn_2");
    assert_eq!(view.turns.len(), 1);
    assert_eq!(view.errors.len(), 1);
    assert_eq!(view.errors[0].retry.as_ref().unwrap().attempt, Some(1));
    assert_eq!(view.notices.len(), 1);
    assert_eq!(view.notices[0].title.as_deref(), Some("Heads up"));
    assert_eq!(view.compactions.len(), 1);
    assert_eq!(view.compactions[0].summary.as_deref(), Some("condensed"));
    assert_eq!(view.prompts.len(), 2);
    let cm1 = view.prompts.iter().find(|p| p.key == "cm1").unwrap();
    assert_eq!(cm1.status, PromptStatus::Queued);
    assert_eq!(cm1.text.as_deref(), Some("hello"));
    let cm2 = view.prompts.iter().find(|p| p.key == "cm2").unwrap();
    assert_eq!(cm2.status, PromptStatus::Indeterminate);
    assert_eq!(
        view.waiting.as_ref().unwrap().reason,
        Some(berry_protocol::PromptWaitReason::Unknown)
    );
    assert_eq!(view.tools.len(), 1);
    assert_eq!(view.tools[0].call_id, "call_9");
    assert_eq!(view.tools[0].status, ToolStatus::Completed);
    assert_eq!(view.images.len(), 1);
    assert_eq!(view.diffs.len(), 1);
    assert_eq!(view.cursor, Some(EventCursor::new(3, 9)));

    // Later events apply on top of the projection baseline.
    let live = make_turn_event(
        sid,
        "evt_live",
        3,
        10,
        "turn_2",
        json!({"type": "goal.updated", "goal": {"goalId": "g2", "objective": "finish B6f", "status": "paused"}}),
    );
    apply_event(&mut state, &live);
    let view = state.session_view(sid).unwrap();
    assert_eq!(view.goal.as_ref().unwrap().goal_id, "g2");
    assert_eq!(view.goal.as_ref().unwrap().status, GoalStatus::Paused);
    assert_eq!(view.workflows.len(), 1, "other projection fields stay");
    assert_eq!(view.streams[0].text, "hi");
    assert_eq!(view.cursor, Some(EventCursor::new(3, 10)));
}

#[test]
fn hub_snapshot_state_empty_mode_is_none_and_clears_stale_derived_fields() {
    let mut state = ClientState::default();
    let sid = "sess_state_clear";
    let ev = make_event(
        sid,
        "evt_stale",
        1,
        1,
        json!({"type": "goal.updated", "goal": {"goalId": "old", "objective": "old", "status": "active"}}),
    );
    apply_event(&mut state, &ev);
    assert!(state.session_view(sid).unwrap().goal.is_some());

    // Hub projection: empty mode object (all null) + no goal (cleared).
    let snapshot_state: SnapshotState = serde_json::from_value(json!({
        "state": "idle",
        "mode": {"mode": null, "permissionMode": null, "interactionMode": null},
        "goal": null,
        "turns": []
    }))
    .unwrap();
    handle_snapshot_required(&mut state, sid, "event_gap");
    assert!(state.session_view(sid).unwrap().needs_resync);
    apply_snapshot_state(&mut state, sid, &snapshot_state);
    let view = state.session_view(sid).unwrap();
    assert!(
        !view.needs_resync,
        "snapshot state overlay clears needs_resync"
    );
    assert_eq!(view.resync_reason, None);
    assert!(view.mode.is_none(), "all-null mode normalizes to None");
    assert!(
        view.goal.is_none(),
        "absent goal clears stale event-derived goal"
    );
    assert_eq!(view.state.as_deref(), Some("idle"));
    assert_eq!(view.cursor, Some(EventCursor::new(1, 1)));
}

// ---------------------------------------------------------------------------
// m) turn.ended closes workflows/subagents left open by that turn
// ---------------------------------------------------------------------------

#[test]
fn turn_ended_closes_open_workflows_and_subagents_and_cleans_template_labels() {
    let mut state = ClientState::default();
    let sid = "sess_threads";

    apply_event(
        &mut state,
        &make_turn_event(
            sid,
            "evt_t_start",
            1,
            1,
            "turn_1",
            json!({"type": "turn.started", "trigger": "user_prompt"}),
        ),
    );
    apply_event(
        &mut state,
        &make_turn_event(
            sid,
            "evt_wf",
            1,
            2,
            "turn_1",
            json!({
                "type": "workflow.started",
                "workflow": {
                    "workflowId": "wf-1",
                    "turnId": "turn_1",
                    "status": "running",
                    "phases": [{"index": 0, "title": "Audit", "status": "in_progress"}],
                    "agents": [{"index": 0, "label": "audit:${slice.id}", "state": "running"}]
                }
            }),
        ),
    );
    apply_event(
        &mut state,
        &make_turn_event(
            sid,
            "evt_sa",
            1,
            3,
            "turn_1",
            json!({
                "type": "subagent.started",
                "subagent": {
                    "agentId": "wf-1:audit:${slice.id}",
                    "turnId": "turn_old",
                    "status": "running",
                    "title": "audit:${slice.id}",
                    "liveText": "partial"
                }
            }),
        ),
    );
    // Sanitization applies as soon as the records are folded.
    {
        let s = session(&state, sid);
        assert_eq!(s.workflows["wf-1"].agents[0].label, "Agent 1");
        assert!(s.subagents["wf-1:audit:${slice.id}"].title.is_none());
    }

    let changes = apply_event(
        &mut state,
        &make_turn_event(
            sid,
            "evt_t_end",
            1,
            4,
            "turn_1",
            json!({
                "type": "turn.ended",
                "outcome": "failed",
                "stopReason": "runner_restarted",
                "error": "runner restarted"
            }),
        ),
    );
    let s = session(&state, sid);
    let workflow = &s.workflows["wf-1"];
    assert_eq!(workflow.status, "failed");
    assert_eq!(workflow.agents[0].state.as_deref(), Some("failed"));
    assert_eq!(workflow.phases[0].status.as_deref(), Some("failed"));
    let subagent = &s.subagents["wf-1:audit:${slice.id}"];
    assert_eq!(subagent.status, "cancelled");
    assert_eq!(subagent.result.as_deref(), Some("partial"));
    assert!(subagent.live_text.is_none());
    assert!(changes.iter().any(|change| matches!(
        change,
        StateChange::WorkflowChanged { workflow_id, status, .. }
            if workflow_id == "wf-1" && status == "failed"
    )));
    assert!(changes.iter().any(|change| matches!(
        change,
        StateChange::SubagentChanged { status, .. } if status == "cancelled"
    )));
}
