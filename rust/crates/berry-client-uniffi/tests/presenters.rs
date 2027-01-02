//! Integration tests for the W1-07 UniFFI presenter surface and the
//! strongly-typed `TimelinePatchFfi`.

use berry_client_kernel::{ClientState, apply_event};
use berry_client_uniffi::{
    TimelinePatchOpFfi, TimelinePresenterFfi, presenter_composer_json, presenter_contract_version,
    presenter_drafts_outbox_json, presenter_interaction_json, presenter_push_route_json,
    presenter_sidebar_json, presenter_timeline_model_json, presenter_turn_view_json,
};
use serde_json::{Value, json};

fn event(session: &str, event_id: &str, seq: i64, payload: Value) -> berry_protocol::BerryEvent {
    serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": 1,
        "seq": seq,
        "timestamp": 1_000 + seq,
        "source": {"kind": "agent", "agent": "claude", "backend": "claude-stream-json"},
        "channel": "transcript",
        "origin": "live",
        "payload": payload
    }))
    .expect("event fixture")
}

#[test]
fn uniffi_timeline_presenter_emits_strongly_typed_incremental_patches() {
    let mut state = ClientState::default();
    let sid = "s1";
    let initial = json!({"sessionId": sid}).to_string();
    let presenter = TimelinePresenterFfi::new(initial, None).unwrap();
    assert_eq!(presenter_contract_version(), 1);

    // seq 1: first delta -> Reset + Streaming.
    let ev1 = event(
        sid,
        "e1",
        1,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "st1", "kind": "text"},
            "offset": 0,
            "delta": "Hi"
        }),
    );
    let changes = apply_event(&mut state, &ev1);
    let view = state.session_view(sid).unwrap();
    let patch = presenter
        .apply(
            serde_json::to_string(&view).unwrap(),
            serde_json::to_string(&changes).unwrap(),
        )
        .unwrap();
    assert_eq!(patch.session_id, "s1");
    assert_eq!(patch.epoch, 1);
    assert_eq!(patch.head_seq, 1);
    assert!(!patch.resync);
    assert!(
        patch
            .ops
            .iter()
            .any(|op| matches!(op, TimelinePatchOpFfi::Reset { epoch: 1, .. }))
    );
    assert!(patch.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOpFfi::Streaming { row_key, stream_id, .. }
            if row_key == "stream:st1" && stream_id.as_deref() == Some("st1")
    )));

    // seq 2: delta -> one AppendText with only the delta.
    let ev2 = event(
        sid,
        "e2",
        2,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "st1", "kind": "text"},
            "offset": 2,
            "delta": " there"
        }),
    );
    let changes = apply_event(&mut state, &ev2);
    let view_json = serde_json::to_string(&state.session_view(sid).unwrap()).unwrap();
    let patch = presenter
        .apply(view_json.clone(), serde_json::to_string(&changes).unwrap())
        .unwrap();
    assert_eq!(patch.head_seq, 2);
    assert_eq!(patch.ops.len(), 1);
    match &patch.ops[0] {
        TimelinePatchOpFfi::AppendText {
            row_key,
            delta,
            offset,
            revision,
            row_hash,
        } => {
            assert_eq!(row_key, "stream:st1");
            assert_eq!(delta, " there");
            assert_eq!(*offset, 8);
            assert_eq!(*revision, 0);
            assert_eq!(row_hash.len(), 16);
        }
        other => panic!("expected AppendText, got {other:?}"),
    }

    // seq 3: tool.started -> ToolInline + ToolGroup upsert, itemJson parses.
    let ev3 = event(
        sid,
        "e3",
        3,
        json!({
            "type": "tool.started",
            "tool": {"callId": "c1", "name": "Bash", "kind": "execute", "title": "Run tests"}
        }),
    );
    let changes = apply_event(&mut state, &ev3);
    let view_json = serde_json::to_string(&state.session_view(sid).unwrap()).unwrap();
    let patch = presenter
        .apply(view_json.clone(), serde_json::to_string(&changes).unwrap())
        .unwrap();
    assert_eq!(patch.head_seq, 3);
    let mut saw_inline = false;
    let mut saw_group = false;
    for op in &patch.ops {
        match op {
            TimelinePatchOpFfi::ToolInline {
                row_key,
                call_id,
                item_json,
                ..
            } => {
                saw_inline = true;
                assert_eq!(row_key, "tool:c1");
                assert_eq!(call_id, "c1");
                let item: Value = serde_json::from_str(item_json).unwrap();
                assert_eq!(item["rowKey"], "tool:c1");
                assert_eq!(item["status"], "in_progress");
            }
            TimelinePatchOpFfi::UpsertItem {
                row_key, item_json, ..
            } if row_key == "tool_group:main" => {
                saw_group = true;
                let item: Value = serde_json::from_str(item_json).unwrap();
                assert_eq!(item["childKeys"][0], "tool:c1");
            }
            _ => {}
        }
    }
    assert!(saw_inline && saw_group);

    // seq 4: permission.requested -> UpsertItem + Status.
    let ev4 = event(
        sid,
        "e4",
        4,
        json!({
            "type": "permission.requested",
            "request": {"requestId": "perm1", "title": "Allow?", "options": []}
        }),
    );
    let changes = apply_event(&mut state, &ev4);
    let view_json = serde_json::to_string(&state.session_view(sid).unwrap()).unwrap();
    let patch = presenter
        .apply(view_json.clone(), serde_json::to_string(&changes).unwrap())
        .unwrap();
    assert_eq!(patch.head_seq, 4);
    assert!(patch
        .ops
        .iter()
        .any(|op| matches!(op, TimelinePatchOpFfi::Status { status_json } if status_json.contains("\"permissionsPending\":1"))));

    // Snapshot JSON stays in sync with the incremental model.
    let snapshot: Value = serde_json::from_str(&presenter.snapshot_json().unwrap()).unwrap();
    assert_eq!(snapshot["headSeq"], 4);
    let rows: Value = serde_json::from_str(&presenter.rows_json().unwrap()).unwrap();
    assert!(
        rows.as_array()
            .unwrap()
            .iter()
            .any(|row| row["rowKey"] == "tool:c1")
    );
    assert!(
        rows.as_array()
            .unwrap()
            .iter()
            .any(|row| row["rowKey"] == "permission:perm1")
    );
}

#[test]
fn uniffi_presenter_free_functions_roundtrip_json() {
    let mut state = ClientState::default();
    let sid = "s2";
    let events = [
        event(
            sid,
            "f1",
            1,
            json!({
                "type": "session.config.changed",
                "config": {
                    "agent": "claude",
                    "model": "claude-opus-4",
                    "reasoningEffort": "high",
                    "contextWindow": 100000
                }
            }),
        ),
        event(
            sid,
            "f2",
            2,
            json!({
                "type": "question.requested",
                "question": {"requestId": "q1", "title": "Pick", "prompt": "Which?", "fields": []}
            }),
        ),
        event(
            sid,
            "f3",
            3,
            json!({
                "type": "prompt.wait_changed",
                "waiting": true,
                "reason": "machine_capacity",
                "machineBusy": 1,
                "machineCapacity": 2
            }),
        ),
    ];
    for ev in &events {
        apply_event(&mut state, ev);
    }
    let view_json = serde_json::to_string(&state.session_view(sid).unwrap()).unwrap();

    // Timeline model.
    let model: Value =
        serde_json::from_str(&presenter_timeline_model_json(view_json.clone(), Some(10)).unwrap())
            .unwrap();
    assert_eq!(model["sessionId"], "s2");
    assert_eq!(model["headSeq"], 3);
    assert!(
        model["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["rowKey"] == "question:q1")
    );

    // Interaction presenter.
    let interaction: Value =
        serde_json::from_str(&presenter_interaction_json(view_json.clone()).unwrap()).unwrap();
    assert_eq!(interaction["pendingQuestions"], 1);
    assert_eq!(interaction["cards"][0]["kind"], "question");

    // Composer presenter.
    let models = json!([{
        "id": "claude-opus-4",
        "name": "Claude Opus 4",
        "agents": ["claude"],
        "reasoningEffortOptions": ["high", "low"],
        "contextWindow": 100000
    }])
    .to_string();
    let composer: Value = serde_json::from_str(
        &presenter_composer_json(view_json.clone(), Some(models), None).unwrap(),
    )
    .unwrap();
    assert_eq!(composer["agent"], "claude");
    assert_eq!(composer["contextWindow"]["severity"], "ok");
    assert_eq!(composer["controls"][3]["id"], "permissionMode");

    // Drafts & Outbox + turn/wait presenters.
    let drafts =
        json!([{"id": "d1", "sessionId": sid, "text": "hi", "createdAt": 1, "updatedAt": 2}])
            .to_string();
    let outbox = json!([{"sessionId": sid, "prompt": "p", "clientMessageId": "cm1", "createdAt": 100, "attempts": 0}]).to_string();
    let drafts_outbox: Value = serde_json::from_str(
        &presenter_drafts_outbox_json(view_json.clone(), Some(drafts), Some(outbox), Some(5_000))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(drafts_outbox["drafts"][0]["id"], "d1");
    assert_eq!(drafts_outbox["outbox"][0]["state"], "pending");
    assert_eq!(
        drafts_outbox["promptWait"]["capacityLabel"]["code"],
        "composer.machineCapacity"
    );
    let turn: Value =
        serde_json::from_str(&presenter_turn_view_json(view_json.clone(), Some(5_000)).unwrap())
            .unwrap();
    assert_eq!(turn["state"], "queued");
    assert_eq!(turn["machineCapacity"], 2);

    // Sidebar presenter.
    let rows = json!([
        {"id": "a", "title": "Deploy fix", "active": true, "contentRevision": 10},
        {"id": "b", "title": "Other", "pinned": true}
    ])
    .to_string();
    let params = json!({"searchQuery": "deploy", "sort": "summary"}).to_string();
    let sidebar: Value =
        serde_json::from_str(&presenter_sidebar_json(rows, Some(params)).unwrap()).unwrap();
    assert_eq!(sidebar["total"], 1);
    assert_eq!(sidebar["rows"][0]["id"], "a");
    assert_eq!(sidebar["rows"][0]["titleHighlight"][0]["end"], 6);

    // DeepLink routing + invalid input error surface.
    let route: Value = serde_json::from_str(
        &presenter_push_route_json("berry://session/abc?requestId=r2".to_string(), None, None)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(route["kind"], "session");
    assert_eq!(route["sessionId"], "abc");
    assert_eq!(route["requestId"], "r2");
    assert!(presenter_timeline_model_json("not-json".to_string(), None).is_err());
    assert!(TimelinePresenterFfi::new("not-json".to_string(), None).is_err());
}
