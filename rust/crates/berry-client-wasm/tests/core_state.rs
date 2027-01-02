//! Native tests for the pure `BerryCore` wrapper (no wasm-bindgen runtime).

use std::cell::RefCell;
use std::rc::Rc;

use berry_client_kernel::HubFrame;
use berry_client_wasm::{BerryCore, CoreError};
use serde_json::{Value, json};

fn sample_event(session: &str, event_id: &str, seq: i64, delta: &str) -> String {
    delta_event(session, event_id, 1, seq, 0, delta)
}

fn delta_event(
    session: &str,
    event_id: &str,
    epoch: i64,
    seq: i64,
    offset: u64,
    delta: &str,
) -> String {
    json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": epoch,
        "seq": seq,
        "timestamp": 100 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "payload": {
            "type": "message.delta",
            "stream": {"streamId": "st1", "kind": "text"},
            "offset": offset,
            "delta": delta
        }
    })
    .to_string()
}

fn event_value(json_text: &str) -> Value {
    serde_json::from_str(json_text).unwrap()
}

#[test]
fn apply_event_json_updates_state_and_snapshot() {
    let mut core = BerryCore::new();
    let changes_json = core
        .apply_event_json(&sample_event("s1", "evt_1", 1, "hi"))
        .unwrap();
    let changes: Vec<Value> = serde_json::from_str(&changes_json).unwrap();
    assert!(!changes.is_empty());

    let snapshot: Value = serde_json::from_str(&core.snapshot_json()).unwrap();
    assert_eq!(snapshot["sessions"][0]["sessionId"], "s1");
    assert_eq!(snapshot["sessions"][0]["streams"][0]["text"], "hi");

    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["sessionId"], "s1");
    assert!(core.session_view_json("missing").is_none());
}

#[test]
fn ingest_hub_frame_handles_event_snapshot_required_and_gap() {
    let mut core = BerryCore::new();

    let event_frame = json!({
        "method": "hub.event",
        "params": {"sessionId": "s1", "event": serde_json::from_str::<Value>(&sample_event("s1", "evt_1", 1, "hi")).unwrap()}
    })
    .to_string();
    let changes: Vec<Value> =
        serde_json::from_str(&core.ingest_hub_frame_json(&event_frame).unwrap()).unwrap();
    assert!(!changes.is_empty());

    let required_frame = json!({
        "method": "hub.snapshot-required",
        "params": {"sessionId": "s1", "reason": "epoch_changed"}
    })
    .to_string();
    let changes: Vec<Value> =
        serde_json::from_str(&core.ingest_hub_frame_json(&required_frame).unwrap()).unwrap();
    assert_eq!(changes[0]["type"], "needs_resync");
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["needsResync"], true);
    assert_eq!(view["resyncReason"], "epoch_changed");

    let gap_frame = json!({
        "method": "hub.event-gap",
        "params": {"sessionId": "s2"}
    })
    .to_string();
    let changes: Vec<Value> =
        serde_json::from_str(&core.ingest_hub_frame_json(&gap_frame).unwrap()).unwrap();
    assert_eq!(changes[0]["type"], "needs_resync");
    assert_eq!(changes[0]["reason"], "event_gap");

    // Unknown / non-mutating frames return "[]".
    assert_eq!(
        core.ingest_hub_frame_json(r#"{"method":"hub.pong","params":{}}"#)
            .unwrap(),
        "[]"
    );
    assert_eq!(
        core.ingest_hub_frame_json(r#"{"method":"hub.event-gap","params":{}}"#)
            .unwrap(),
        "[]"
    );
    assert!(core.ingest_hub_frame_json("not json").is_err());
}

#[test]
fn snapshot_is_applied_only_when_session_id_matches() {
    let mut core = BerryCore::new();
    let snapshot = json!({
        "sessionId": "s1",
        "epoch": 2,
        "lastSeq": 7,
        "messages": [{"id": "m1", "seq": 3, "text": "hello"}]
    })
    .to_string();

    let err = core.apply_snapshot_json("other", &snapshot).unwrap_err();
    assert!(matches!(err, CoreError { .. }));
    assert!(err.to_string().contains("does not match"));

    let changes: Vec<Value> =
        serde_json::from_str(&core.apply_snapshot_json("s1", &snapshot).unwrap()).unwrap();
    assert_eq!(changes[0]["type"], "snapshot_applied");
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["epoch"], 2);
    assert_eq!(view["lastSeq"], 7);
    assert_eq!(view["messages"][0]["text"], "hello");
    assert_eq!(view["needsResync"], false);
}

#[test]
fn reset_for_resync_clears_cursor_and_notifier_fires() {
    let mut core = BerryCore::new();
    core.apply_event_json(&sample_event("s1", "evt_1", 1, "hi"))
        .unwrap();

    let seen: Rc<RefCell<Vec<(String, String)>>> = Rc::new(RefCell::new(Vec::new()));
    let sink = seen.clone();
    core.set_notifier(Some(Box::new(move |kind, payload| {
        sink.borrow_mut().push((kind, payload));
    })));

    let changes: Vec<Value> =
        serde_json::from_str(&core.reset_session_for_resync("s1", "manual")).unwrap();
    assert_eq!(changes[0]["type"], "needs_resync");
    assert_eq!(changes[0]["reason"], "manual");
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert!(view["cursor"].is_null());
    assert_eq!(view["needsResync"], true);

    let seen = seen.borrow();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].0, "state_changes");
    assert!(seen[0].1.contains("needs_resync"));

    // hub gap parser sanity through public re-export.
    assert!(matches!(
        berry_client_kernel::parse_hub_frame(&json!({"method": "hub.event-gap", "params": {}})),
        HubFrame::EventGap {
            session_id: None,
            ..
        }
    ));
}

#[test]
fn apply_snapshot_state_json_overlays_projection_and_keeps_timeline() {
    let mut core = BerryCore::new();
    // Simulate a resync: reset + replay one recent stream delta event.
    core.reset_session_for_resync("s1", "snapshot_sync");
    core.apply_event_json(&sample_event("s1", "evt_1", 1, "hi"))
        .unwrap();

    let state_json = json!({
        "state": "running",
        "mode": {"mode": null, "permissionMode": "acceptEdits", "interactionMode": "default"},
        "goal": {"goalId": "g1", "objective": "ship B6f", "status": "active", "tokensUsed": 3},
        "goalCommands": [{"action": "set", "objective": "ship B6f", "executedLocally": false, "seq": 1}],
        "plan": {"planId": "p1", "kind": "proposed_plan", "status": "proposed", "markdown": "# P"},
        "workflows": [{"workflowId": "wf1", "status": "running"}],
        "background": [{"taskId": "bt1", "status": "waiting", "needsUserAction": true}],
        "subagents": [{"agentId": "sa1", "status": "running"}],
        "pendingPermissions": [{"requestId": "perm1", "title": "Allow?"}],
        "questions": [{"requestId": "q1", "prompt": "Pick"}],
        "usage": {"inputTokens": 1, "outputTokens": 2},
        "usageRoundSummaries": [{"round": 1}],
        "rateLimit": {"remaining": 9},
        "activeTurn": {"turnId": "t2", "status": "running"},
        "turns": [{"turnId": "t1", "outcome": "completed"}],
        "errors": [{"error": {"id": "e1", "kind": "provider_error", "message": "oops"}, "resolved": false}],
        "notices": [{"id": "n1", "severity": "info", "title": "Note"}],
        "compactions": [{"id": "c1", "status": "completed", "summary": "condensed"}],
        "prompts": [{"key": "cm1", "status": "queued", "text": "hello"}],
        "waiting": {"waiting": true, "reason": "approval"},
        "tools": [{"callId": "call_1", "name": "Read", "status": "completed"}],
        "images": [{"imageId": "img1"}],
        "diffs": [{"path": "a.rs", "diff": "+x"}]
    })
    .to_string();

    let changes: Vec<Value> =
        serde_json::from_str(&core.apply_snapshot_state_json("s1", &state_json).unwrap()).unwrap();
    assert_eq!(changes[0]["type"], "snapshot_applied");

    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["state"], "running");
    assert_eq!(view["mode"]["permissionMode"], "acceptEdits");
    assert_eq!(view["mode"]["interactionMode"], "default");
    assert_eq!(view["goal"]["objective"], "ship B6f");
    assert_eq!(view["goalCommands"][0]["action"], "set");
    assert_eq!(view["plan"]["planId"], "p1");
    assert_eq!(view["workflows"][0]["workflowId"], "wf1");
    assert_eq!(view["background"][0]["needsUserAction"], true);
    assert_eq!(view["subagents"][0]["agentId"], "sa1");
    assert_eq!(view["pendingPermissions"][0]["requestId"], "perm1");
    assert_eq!(view["questions"][0]["requestId"], "q1");
    assert_eq!(view["usage"]["inputTokens"], 1);
    assert_eq!(view["usageRoundSummaries"][0]["round"], 1);
    assert_eq!(view["rateLimit"]["remaining"], 9);
    assert_eq!(view["activeTurn"]["turnId"], "t2");
    assert_eq!(view["turns"][0]["turnId"], "t1");
    assert_eq!(view["errors"][0]["error"]["id"], "e1");
    assert_eq!(view["notices"][0]["id"], "n1");
    assert_eq!(view["compactions"][0]["id"], "c1");
    assert_eq!(view["prompts"][0]["status"], "queued");
    assert_eq!(view["waiting"]["reason"], "unknown");
    assert_eq!(view["tools"][0]["callId"], "call_1");
    assert_eq!(view["images"][0]["imageId"], "img1");
    assert_eq!(view["diffs"][0]["path"], "a.rs");
    // Timeline from recentEvents replay is preserved.
    assert_eq!(view["streams"][0]["text"], "hi");

    // Invalid JSON is rejected without touching state.
    let err = core
        .apply_snapshot_state_json("s1", "not json")
        .unwrap_err();
    assert!(err.to_string().contains("invalid SnapshotState JSON"));

    // Unknown session is created by the overlay; a resync flag is cleared.
    core.reset_session_for_resync("s_new", "manual");
    let changes: Vec<Value> = serde_json::from_str(
        &core
            .apply_snapshot_state_json("s_new", r#"{"state":"idle"}"#)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(changes[0]["type"], "snapshot_applied");
    let view: Value = serde_json::from_str(&core.session_view_json("s_new").unwrap()).unwrap();
    assert_eq!(view["state"], "idle");
    assert_eq!(view["needsResync"], false);
}

#[test]
fn apply_remote_snapshot_json_seats_title_cursor_state_and_events() {
    let mut core = BerryCore::new();
    let seen: Rc<RefCell<Vec<(String, String)>>> = Rc::new(RefCell::new(Vec::new()));
    let sink = seen.clone();
    core.set_notifier(Some(Box::new(move |kind, payload| {
        sink.borrow_mut().push((kind, payload));
    })));

    let snapshot = json!({
        "session": {
            "id": "s1",
            "title": "Remote title",
            "status": "active",
            "pinned": true,
            "permissionMode": "acceptEdits",
            "interactionMode": "default"
        },
        "cursor": {"epoch": 2, "seq": 3},
        "recentEvents": [
            event_value(&delta_event("s1", "evt_r1", 2, 1, 0, "hel")),
            event_value(&delta_event("s1", "evt_r2", 2, 2, 3, "lo")),
        ],
        "state": {
            "state": "running",
            "mode": {"mode": null, "permissionMode": "acceptEdits", "interactionMode": "default"},
            "goal": {"goalId": "g1", "objective": "ship", "status": "active"},
            "plan": {"planId": "p1", "kind": "proposed_plan", "status": "proposed", "markdown": "# P"},
            "tools": [{"callId": "call_1", "name": "Read", "status": "completed"}]
        }
    })
    .to_string();

    let changes: Vec<Value> =
        serde_json::from_str(&core.apply_remote_snapshot_json("s1", &snapshot).unwrap()).unwrap();
    assert_eq!(changes[0]["type"], "needs_resync");
    let last = changes.last().unwrap();
    assert_eq!(last["type"], "snapshot_applied");
    assert_eq!(last["sessionId"], "s1");
    assert_eq!(last["epoch"], 2);
    assert_eq!(last["cursor"]["epoch"], 2);
    assert_eq!(last["cursor"]["seq"], 3);

    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["title"], "Remote title");
    assert_eq!(view["epoch"], 2);
    assert_eq!(view["lastSeq"], 3);
    assert_eq!(view["cursor"]["epoch"], 2);
    assert_eq!(view["cursor"]["seq"], 3);
    assert_eq!(view["needsResync"], false);
    assert_eq!(view["state"], "running");
    assert_eq!(view["mode"]["permissionMode"], "acceptEdits");
    assert_eq!(view["goal"]["objective"], "ship");
    assert_eq!(view["plan"]["planId"], "p1");
    assert_eq!(view["tools"][0]["callId"], "call_1");
    assert_eq!(view["streams"][0]["streamId"], "st1");
    assert_eq!(view["streams"][0]["text"], "hello");

    // One atomic call -> one listener notification carrying SnapshotApplied.
    {
        let got = seen.borrow();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, "state_changes");
        assert!(got[0].1.contains("snapshot_applied"));
    }

    // Re-applying the same snapshot rebuilds the identical final view.
    core.apply_remote_snapshot_json("s1", &snapshot).unwrap();
    let again: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(again, view);

    // A live event at seq 4 continues from the snapshot cursor (no seq gap),
    // and the replayed stream keeps accumulating.
    let next: Vec<Value> = serde_json::from_str(
        &core
            .apply_event_json(&delta_event("s1", "evt_r3", 2, 4, 5, " world"))
            .unwrap(),
    )
    .unwrap();
    assert!(next.iter().all(|c| c["type"] != "needs_resync"));
    assert!(next.iter().any(|c| c["type"] == "stream_delta"));
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["cursor"]["epoch"], 2);
    assert_eq!(view["cursor"]["seq"], 4);
    assert_eq!(view["lastSeq"], 4);
    assert_eq!(view["streams"][0]["text"], "hello world");
    assert_eq!(view["needsResync"], false);
}

#[test]
fn apply_remote_snapshot_json_continues_a_stream_started_before_the_window() {
    let mut core = BerryCore::new();
    // The recent-events window begins mid-stream: the first delta carries an
    // offset past zero (the earlier text predates the snapshot window).
    let snapshot = json!({
        "session": {"id": "s1", "title": "Mid-stream", "status": "active"},
        "cursor": {"epoch": 1, "seq": 2},
        "recentEvents": [
            event_value(&delta_event("s1", "evt_a", 1, 1, 5, "tail")),
            event_value(&delta_event("s1", "evt_b", 1, 2, 9, "end")),
        ]
    })
    .to_string();
    let changes: Vec<Value> =
        serde_json::from_str(&core.apply_remote_snapshot_json("s1", &snapshot).unwrap()).unwrap();
    assert_eq!(changes[0]["type"], "needs_resync");
    assert_eq!(changes[0]["reason"], "snapshot_sync");
    assert!(
        !changes.iter().any(|c| matches!(
            c["type"].as_str(),
            Some("stream_desync") | Some("needs_resync")
        ) && c["reason"].as_str() != Some("snapshot_sync")),
        "replaying a mid-stream window must not flag a stream desync: {changes:?}"
    );
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["streams"][0]["text"], "tailend");
    assert_eq!(view["needsResync"], false);

    // A live delta continuing at offset 12 appends without a desync.
    let next: Vec<Value> = serde_json::from_str(
        &core
            .apply_event_json(&delta_event("s1", "evt_c", 1, 3, 12, "!"))
            .unwrap(),
    )
    .unwrap();
    assert!(next.iter().all(|c| c["type"] != "needs_resync"));
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["streams"][0]["text"], "tailend!");
}

#[test]
fn apply_remote_snapshot_json_rejects_mismatch_and_invalid_json_without_mutating_state() {
    let mut core = BerryCore::new();
    core.apply_event_json(&sample_event("s1", "evt_1", 1, "keep"))
        .unwrap();
    let before = core.session_view_json("s1").unwrap();

    let mismatch = json!({
        "session": {"id": "other", "title": "Wrong"},
        "cursor": {"epoch": 9, "seq": 99},
        "recentEvents": [],
        "state": {"state": "idle"}
    })
    .to_string();
    let err = core
        .apply_remote_snapshot_json("s1", &mismatch)
        .unwrap_err();
    assert!(err.to_string().contains("does not match"));
    assert_eq!(core.session_view_json("s1").unwrap(), before);
    assert!(core.session_view_json("other").is_none());

    for bad in ["not json", r#"{"cursor":{"epoch":1,"seq":1}}"#] {
        let err = core.apply_remote_snapshot_json("s1", bad).unwrap_err();
        assert!(err.to_string().contains("invalid RemoteSnapshot JSON"));
        assert_eq!(core.session_view_json("s1").unwrap(), before);
    }
}

#[test]
fn apply_remote_snapshot_json_accepts_old_hub_without_state() {
    let mut core = BerryCore::new();
    let snapshot = json!({
        "session": {
            "id": "old1",
            "title": "Legacy title",
            "permissionMode": "ask",
            "interactionMode": "plan"
        },
        "cursor": {"epoch": 3, "seq": 2},
        "recentEvents": [
            event_value(&delta_event("old1", "evt_o1", 3, 1, 0, "x")),
            event_value(&delta_event("old1", "evt_o2", 3, 2, 1, "y")),
        ]
    })
    .to_string();
    let changes: Vec<Value> =
        serde_json::from_str(&core.apply_remote_snapshot_json("old1", &snapshot).unwrap()).unwrap();
    assert_eq!(changes.last().unwrap()["type"], "snapshot_applied");

    let view: Value = serde_json::from_str(&core.session_view_json("old1").unwrap()).unwrap();
    assert_eq!(view["title"], "Legacy title");
    assert_eq!(view["epoch"], 3);
    assert_eq!(view["lastSeq"], 2);
    assert_eq!(view["cursor"]["epoch"], 3);
    assert_eq!(view["cursor"]["seq"], 2);
    assert_eq!(view["needsResync"], false);
    assert!(view["state"].is_null());
    // Without the `state` projection the mode is seeded from the session DTO.
    assert_eq!(view["mode"]["permissionMode"], "ask");
    assert_eq!(view["mode"]["interactionMode"], "plan");
    assert_eq!(view["streams"][0]["text"], "xy");

    // `state: null` (explicitly absent projection) is equally accepted.
    let null_state = json!({
        "session": {"id": "old2", "title": "Null state", "permissionMode": "auto"},
        "cursor": {"epoch": 1, "seq": 0},
        "recentEvents": [],
        "state": null
    })
    .to_string();
    core.apply_remote_snapshot_json("old2", &null_state)
        .unwrap();
    let view: Value = serde_json::from_str(&core.session_view_json("old2").unwrap()).unwrap();
    assert_eq!(view["title"], "Null state");
    assert_eq!(view["mode"]["permissionMode"], "auto");
    assert_eq!(view["epoch"], 1);
    assert_eq!(view["lastSeq"], 0);
    assert_eq!(view["needsResync"], false);
}

#[test]
fn append_local_user_message_dedupes_and_replaces_by_local_id() {
    let mut core = BerryCore::new();
    // Open the session first (snapshot seats epoch/cursor, as in the W1 flow).
    core.apply_remote_snapshot_json(
        "s1",
        &json!({
            "session": {"id": "s1", "title": "Chat"},
            "cursor": {"epoch": 1, "seq": 0},
            "recentEvents": []
        })
        .to_string(),
    )
    .unwrap();

    let seen: Rc<RefCell<Vec<(String, String)>>> = Rc::new(RefCell::new(Vec::new()));
    let sink = seen.clone();
    core.set_notifier(Some(Box::new(move |kind, payload| {
        sink.borrow_mut().push((kind, payload));
    })));

    let changes: Vec<Value> =
        serde_json::from_str(&core.append_local_user_message("s1", Some("cm1"), "hello")).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0]["type"], "user_message");
    assert_eq!(changes[0]["itemId"], "cm1");
    assert_eq!(changes[0]["sessionId"], "s1");
    assert_eq!(changes[0]["text"], "hello");

    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["messages"].as_array().unwrap().len(), 1);
    assert_eq!(view["messages"][0]["id"], "cm1");
    assert_eq!(view["messages"][0]["role"], "user");
    assert_eq!(view["messages"][0]["kind"], "message");
    assert_eq!(view["messages"][0]["text"], "hello");
    assert_eq!(view["messages"][0]["localId"], "cm1");
    assert_eq!(seen.borrow().len(), 1);

    // Same id + same text -> no change, no duplicate, no notification.
    assert_eq!(
        core.append_local_user_message("s1", Some("cm1"), "hello"),
        "[]"
    );
    assert_eq!(seen.borrow().len(), 1);
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["messages"].as_array().unwrap().len(), 1);

    // Same id + changed text -> replace in place.
    let changes: Vec<Value> =
        serde_json::from_str(&core.append_local_user_message("s1", Some("cm1"), "hello!")).unwrap();
    assert_eq!(changes[0]["type"], "user_message");
    assert_eq!(changes[0]["text"], "hello!");
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["messages"].as_array().unwrap().len(), 1);
    assert_eq!(view["messages"][0]["text"], "hello!");

    // A later live `prompt.queued` carrying the same clientMessageId + text
    // does not duplicate the optimistic row (and emits no UserMessage).
    let queued: Vec<Value> = serde_json::from_str(
        &core
            .apply_event_json(
                &json!({
                    "schemaVersion": 1,
                    "eventId": "evt_q1",
                    "sessionId": "s1",
                    "epoch": 1,
                    "seq": 1,
                    "timestamp": 500,
                    "source": {"kind": "agent", "agent": "claude"},
                    "channel": "transcript",
                    "payload": {"type": "prompt.queued", "clientMessageId": "cm1", "text": "hello!"}
                })
                .to_string(),
            )
            .unwrap(),
    )
    .unwrap();
    assert!(queued.iter().all(|c| c["type"] != "user_message"));
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["messages"].as_array().unwrap().len(), 1);

    // Reverse order: hub `prompt.queued` first, then the optimistic append
    // with the same local id, still yields a single row (text updated).
    core.apply_event_json(
        &json!({
            "schemaVersion": 1,
            "eventId": "evt_q2",
            "sessionId": "s1",
            "epoch": 1,
            "seq": 2,
            "timestamp": 600,
            "source": {"kind": "agent", "agent": "claude"},
            "channel": "transcript",
            "payload": {"type": "prompt.queued", "clientMessageId": "cm2", "text": "from hub"}
        })
        .to_string(),
    )
    .unwrap();
    let changes: Vec<Value> =
        serde_json::from_str(&core.append_local_user_message("s1", Some("cm2"), "from hub"))
            .unwrap();
    assert!(changes.is_empty());
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["messages"].as_array().unwrap().len(), 2);

    let changes: Vec<Value> =
        serde_json::from_str(&core.append_local_user_message("s1", Some("cm2"), "from hub edited"))
            .unwrap();
    assert_eq!(changes[0]["type"], "user_message");
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["messages"].as_array().unwrap().len(), 2);
    let cm2 = view["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["localId"] == "cm2")
        .unwrap();
    assert_eq!(cm2["text"], "from hub edited");

    // Omitting / blanking local_id generates distinct client-only `local-…` ids.
    let auto1: Vec<Value> =
        serde_json::from_str(&core.append_local_user_message("s1", None, "auto 1")).unwrap();
    let auto1_id = auto1[0]["itemId"].as_str().unwrap().to_string();
    assert!(auto1_id.starts_with("local-"));
    let auto2: Vec<Value> =
        serde_json::from_str(&core.append_local_user_message("s1", Some("  "), "auto 2")).unwrap();
    let auto2_id = auto2[0]["itemId"].as_str().unwrap().to_string();
    assert!(auto2_id.starts_with("local-"));
    assert_ne!(auto1_id, auto2_id);
    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["messages"].as_array().unwrap().len(), 4);
}

#[test]
fn set_connection_json_updates_snapshot_and_notifies_only_on_change() {
    let mut core = BerryCore::new();
    let seen: Rc<RefCell<Vec<(String, String)>>> = Rc::new(RefCell::new(Vec::new()));
    let sink = seen.clone();
    core.set_notifier(Some(Box::new(move |kind, payload| {
        sink.borrow_mut().push((kind, payload));
    })));

    let connected = r#"{"status":"connected","hubVersion":"v29.282-stack","protocolVersion":1,"apiVersion":1,"lastConnectedAt":1234,"reconnectAttempt":0}"#;
    let applied: Value =
        serde_json::from_str(&core.set_connection_json(connected).unwrap()).unwrap();
    assert_eq!(applied["status"], "connected");
    assert_eq!(applied["hubVersion"], "v29.282-stack");
    assert_eq!(applied["protocolVersion"], 1);
    assert_eq!(applied["apiVersion"], 1);
    assert_eq!(applied["lastConnectedAt"], 1234);

    let snapshot: Value = serde_json::from_str(&core.snapshot_json()).unwrap();
    assert_eq!(snapshot["connection"]["status"], "connected");
    assert_eq!(snapshot["connection"]["hubVersion"], "v29.282-stack");
    {
        let got = seen.borrow();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, "connection");
        let payload: Value = serde_json::from_str(&got[0].1).unwrap();
        assert_eq!(payload["status"], "connected");
    }

    // Same JSON again -> no state change, no new notification.
    core.set_connection_json(connected).unwrap();
    assert_eq!(seen.borrow().len(), 1);

    // Partial JSON: missing fields take defaults (connection state replaced).
    let applied: Value = serde_json::from_str(
        &core
            .set_connection_json(
                r#"{"status":"reconnecting","reconnectAttempt":2,"lastError":"socket closed"}"#,
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(applied["status"], "reconnecting");
    assert_eq!(applied["reconnectAttempt"], 2);
    assert_eq!(applied["lastError"], "socket closed");
    assert!(applied["hubVersion"].is_null());
    assert_eq!(seen.borrow().len(), 2);
    let snapshot: Value = serde_json::from_str(&core.snapshot_json()).unwrap();
    assert_eq!(snapshot["connection"]["status"], "reconnecting");

    // Invalid JSON / unknown status -> error without touching state.
    for bad in ["not json", r#"{"status":"bogus"}"#] {
        let err = core.set_connection_json(bad).unwrap_err();
        assert!(err.to_string().contains("invalid ConnectionState JSON"));
        let snapshot: Value = serde_json::from_str(&core.snapshot_json()).unwrap();
        assert_eq!(snapshot["connection"]["status"], "reconnecting");
        assert_eq!(snapshot["connection"]["reconnectAttempt"], 2);
        assert_eq!(seen.borrow().len(), 2);
    }
}
