//! Native tests for the W1-07 presenter surface exposed through
//! `berry-client-wasm::BerryCore` (the same JSON API the wasm-bindgen layer
//! forwards to the browser) plus the shared presenter JSON entry points.

use berry_client_wasm::BerryCore;
use serde_json::{Value, json};

fn event(session: &str, event_id: &str, seq: i64, payload: Value) -> String {
    json!({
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
    })
    .to_string()
}

#[test]
fn berry_core_streams_incremental_timeline_patches_and_keeps_old_api() {
    let mut core = BerryCore::new();
    let sid = "s1";

    // seq 1: first delta creates the streaming row.
    let patch: Value = serde_json::from_str(
        &core
            .apply_event_timeline_json(&event(
                sid,
                "e1",
                1,
                json!({
                    "type": "message.delta",
                    "stream": {"streamId": "st1", "kind": "text"},
                    "offset": 0,
                    "delta": "Hel"
                }),
            ))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(patch["sessionId"], "s1");
    assert_eq!(patch["headSeq"], 1);
    assert_eq!(patch["epoch"], 1);
    let ops = patch["ops"].as_array().unwrap();
    assert!(ops.iter().any(|op| op["op"] == "reset"));
    assert!(ops.iter().any(|op| {
        op["op"] == "streaming"
            && op["item"]["rowKey"] == "stream:st1"
            && op["item"]["text"] == "Hel"
    }));

    // seq 2: delta -> single append_text op, no full item.
    let patch: Value = serde_json::from_str(
        &core
            .apply_event_timeline_json(&event(
                sid,
                "e2",
                2,
                json!({
                    "type": "message.delta",
                    "stream": {"streamId": "st1", "kind": "text"},
                    "offset": 3,
                    "delta": "lo!"
                }),
            ))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(patch["headSeq"], 2);
    let ops = patch["ops"].as_array().unwrap();
    assert_eq!(ops.len(), 1);
    assert_eq!(ops[0]["op"], "append_text");
    assert_eq!(ops[0]["rowKey"], "stream:st1");
    assert_eq!(ops[0]["delta"], "lo!");
    assert_eq!(ops[0]["offset"], 6);

    // seq 3: tool.started -> tool_inline + tool_group upsert.
    let patch: Value = serde_json::from_str(
        &core
            .apply_event_timeline_json(&event(
                sid,
                "e3",
                3,
                json!({
                    "type": "tool.started",
                    "tool": {"callId": "c1", "name": "Bash", "kind": "execute", "title": "Run"}
                }),
            ))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(patch["headSeq"], 3);
    let ops = patch["ops"].as_array().unwrap();
    assert!(
        ops.iter()
            .any(|op| op["op"] == "tool_inline" && op["callId"] == "c1")
    );
    assert!(
        ops.iter()
            .any(|op| op["op"] == "upsert_item" && op["item"]["rowKey"] == "tool_group:main")
    );

    // Existing old API still returns the StateChange[] and SessionView JSON.
    let changes_json = core
        .apply_event_json(&event(
            sid,
            "e4",
            4,
            json!({"type": "tool.completed", "tool": {"callId": "c1"}}),
        ))
        .unwrap();
    let changes: Value = serde_json::from_str(&changes_json).unwrap();
    assert_eq!(changes[0]["type"], "tool_updated");
    assert_eq!(changes[0]["status"], "completed");
    let patch: Value =
        serde_json::from_str(&core.timeline_patch_json(sid, &changes_json).unwrap()).unwrap();
    assert_eq!(patch["headSeq"], 4);
    let ops = patch["ops"].as_array().unwrap();
    assert_eq!(ops.len(), 1);
    assert_eq!(ops[0]["op"], "tool_inline");
    assert_eq!(ops[0]["item"]["status"], "completed");

    // Full timeline model JSON (seeds cache too).
    let model: Value =
        serde_json::from_str(&core.timeline_model_json(sid, None).unwrap().unwrap()).unwrap();
    assert_eq!(model["sessionId"], "s1");
    assert_eq!(model["headSeq"], 4);
    let row_keys: Vec<&str> = model["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["rowKey"].as_str().unwrap())
        .collect();
    assert_eq!(row_keys, vec!["stream:st1", "tool_group:main", "tool:c1"]);

    let view: Value = serde_json::from_str(&core.session_view_json("s1").unwrap()).unwrap();
    assert_eq!(view["sessionId"], "s1");
    assert_eq!(view["streams"][0]["text"], "Hello!");
    assert!(core.timeline_model_json("missing", None).unwrap().is_none());
}

#[test]
fn berry_core_exposes_interaction_composer_turn_and_drafts_presenters() {
    let mut core = BerryCore::new();
    let sid = "s2";
    let events = [
        event(
            sid,
            "p1",
            1,
            json!({
                "type": "session.config.changed",
                "config": {
                    "agent": "claude",
                    "model": "claude-opus-4",
                    "reasoningEffort": "medium",
                    "permissionMode": "default",
                    "contextWindow": 200000
                }
            }),
        ),
        event(
            sid,
            "p2",
            2,
            json!({
                "type": "usage.updated",
                "usage": {"inputTokens": 120000, "outputTokens": 40000, "contextTokens": 160000}
            }),
        ),
        event(
            sid,
            "p3",
            3,
            json!({
                "type": "permission.requested",
                "request": {
                    "requestId": "perm1",
                    "title": "Allow bash?",
                    "options": [
                        {"optionId": "allow", "name": "Allow", "kind": "allow_once"},
                        {"optionId": "allow_always", "name": "Always", "kind": "allow_always"}
                    ]
                }
            }),
        ),
        event(
            sid,
            "p4",
            4,
            json!({
                "type": "prompt.wait_changed",
                "waiting": true,
                "reason": "machine_capacity",
                "machineBusy": 2,
                "machineCapacity": 4
            }),
        ),
    ];
    for ev in &events {
        core.apply_event_json(ev).unwrap();
    }

    let interaction: Value =
        serde_json::from_str(&core.interaction_json(sid).unwrap().unwrap()).unwrap();
    assert_eq!(interaction["pendingPermissions"], 1);
    assert_eq!(interaction["cards"][0]["kind"], "permission");
    assert_eq!(
        interaction["cards"][0]["permission"]["allowAlwaysOptionId"],
        "allow_always"
    );

    let models = json!([{
        "id": "claude-opus-4",
        "name": "Claude Opus 4",
        "agents": ["claude"],
        "reasoningEffortOptions": ["high", "low", "medium"],
        "contextWindow": 200000
    }])
    .to_string();
    let composer: Value = serde_json::from_str(
        &core
            .composer_json(sid, Some(&models), None)
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(composer["agent"], "claude");
    assert_eq!(composer["model"], "claude-opus-4");
    assert_eq!(composer["contextWindow"]["percent"], 80.0);
    assert_eq!(composer["contextWindow"]["severity"], "warning");
    assert_eq!(composer["contextWindow"]["compactSuggested"], true);

    let turn: Value =
        serde_json::from_str(&core.turn_view_json(sid, Some(9_999)).unwrap().unwrap()).unwrap();
    assert_eq!(turn["state"], "queued");
    assert_eq!(turn["wait"]["machineCapacity"], 4);
    assert_eq!(turn["wait"]["machineBusy"], 2);
    assert_eq!(
        turn["wait"]["capacityLabel"]["code"],
        "composer.machineCapacity"
    );

    let drafts = json!([{
        "id": "d1",
        "sessionId": sid,
        "text": "draft",
        "createdAt": 100,
        "updatedAt": 200
    }])
    .to_string();
    let outbox = json!([{
        "sessionId": sid,
        "prompt": "hello",
        "clientMessageId": "cm1",
        "createdAt": 1000,
        "attempts": 1,
        "lastError": "timeout"
    }])
    .to_string();
    let drafts_outbox: Value = serde_json::from_str(
        &core
            .drafts_outbox_json(sid, Some(&drafts), Some(&outbox), Some(5_000))
            .unwrap()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(drafts_outbox["drafts"][0]["id"], "d1");
    assert_eq!(drafts_outbox["outbox"][0]["state"], "retrying");
    assert_eq!(drafts_outbox["outbox"][0]["retryDelayMs"], 1000);
}

#[test]
fn wasm_shared_presenter_json_entrypoints_validate_inputs() {
    // Sidebar view JSON.
    let rows = json!([{"id": "a", "title": "Alpha", "active": true}]).to_string();
    let sidebar: Value = serde_json::from_str(
        &berry_client_kernel::presenters::api::sidebar_view_json(&rows, None).unwrap(),
    )
    .unwrap();
    assert_eq!(sidebar["rows"][0]["id"], "a");

    // DeepLink routing JSON.
    let route: Value = serde_json::from_str(
        &berry_client_kernel::presenters::api::push_route_json(
            "/sessions/s9?requestId=r1",
            None,
            None,
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(route["kind"], "session");
    assert_eq!(route["sessionId"], "s9");
    assert_eq!(route["requestId"], "r1");

    // Invalid input produces an error string, never a panic.
    assert!(berry_client_kernel::presenters::api::timeline_model_json("not json", None).is_err());
    assert!(berry_client_kernel::presenters::api::sidebar_view_json("{}", None).is_err());
}
