//! Golden + cross-event incremental patch tests for the W1-07 presenters
//! (`TimelineRenderModel`, `SidebarViewModel`, `ComposerCapabilityModel`,
//! `InteractionPresenter`, `DraftsOutboxPresenter` / `TurnView`,
//! `PushDecoder`) and the strongly-typed `TimelinePatch`.

use berry_client_core::presenters::api;
use berry_client_core::presenters::*;
use berry_client_core::{
    ClientState, DraftsOutboxPresenter, InteractionPresenter, SessionView, TimelinePatchOp,
    TimelineRenderModel, TurnView, apply_event,
};
use berry_protocol::{AttachmentRef, DraftDto, ModelInfo, PermissionRequestRecord};
use serde_json::{Value, json};

fn make_event(session: &str, event_id: &str, epoch: i64, seq: i64, payload: Value) -> Value {
    json!({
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
    })
}

fn event(
    session: &str,
    event_id: &str,
    epoch: i64,
    seq: i64,
    payload: Value,
) -> berry_protocol::BerryEvent {
    serde_json::from_value(make_event(session, event_id, epoch, seq, payload))
        .expect("event fixture must decode as BerryEvent")
}

fn turn_event(
    session: &str,
    event_id: &str,
    epoch: i64,
    seq: i64,
    turn_id: &str,
    payload: Value,
) -> berry_protocol::BerryEvent {
    let mut value = make_event(session, event_id, epoch, seq, payload);
    value["turnId"] = json!(turn_id);
    serde_json::from_value(value).expect("turn event fixture must decode as BerryEvent")
}

fn view_of(state: &ClientState, sid: &str) -> SessionView {
    state.session_view(sid).expect("session view")
}

// ---------------------------------------------------------------------------
// 1. TimelineRenderModel golden: folding, nesting, stable keys/hashes, window
// ---------------------------------------------------------------------------

#[test]
fn timeline_render_model_golden_snapshot() {
    let mut state = ClientState::default();
    let sid = "sess_timeline";
    let events = vec![
        turn_event(
            sid,
            "e1",
            1,
            1,
            "turn_1",
            json!({"type": "turn.started", "model": "claude-opus-4"}),
        ),
        event(
            sid,
            "e2",
            1,
            2,
            json!({
                "type": "thinking.settled",
                "stream": {"streamId": "th1", "kind": "reasoning"},
                "itemId": "thm1",
                "finalText": "First thought"
            }),
        ),
        event(
            sid,
            "e3",
            1,
            3,
            json!({
                "type": "thinking.settled",
                "stream": {"streamId": "th2", "kind": "reasoning"},
                "itemId": "thm2",
                "finalText": "Second thought"
            }),
        ),
        event(
            sid,
            "e4",
            1,
            4,
            json!({
                "type": "message.settled",
                "stream": {"streamId": "m1", "kind": "text"},
                "itemId": "msg1",
                "finalText": "Hello"
            }),
        ),
        event(
            sid,
            "e5",
            1,
            5,
            json!({
                "type": "tool.started",
                "tool": {"callId": "c1", "name": "Bash", "kind": "execute", "title": "Run tests"}
            }),
        ),
        event(
            sid,
            "e6",
            1,
            6,
            json!({
                "type": "subagent.started",
                "subagent": {"agentId": "sub1", "title": "helper", "status": "running"}
            }),
        ),
        event(
            sid,
            "e7",
            1,
            7,
            json!({
                "type": "tool.started",
                "tool": {"callId": "c2", "name": "Read", "kind": "read", "agentId": "sub1"}
            }),
        ),
    ];
    for item in events {
        apply_event(&mut state, &item);
    }
    let view = view_of(&state, sid);
    let model = TimelineRenderModel::from_view(&view, None);

    let keys: Vec<&str> = model.rows.iter().map(|row| row.row_key.as_str()).collect();
    assert_eq!(
        keys,
        vec![
            "thinking:thm1",
            "msg:msg1",
            "tool_group:main",
            "tool:c1",
            "subagent:sub1",
            "tool:c2"
        ]
    );

    // Consecutive thinking blocks merge into one row with both item ids.
    let thinking = &model.rows[0];
    assert_eq!(thinking.kind, RenderItemKind::Thinking);
    assert_eq!(
        thinking.text.as_deref(),
        Some("First thought\n\nSecond thought")
    );
    assert_eq!(thinking.meta, Some(json!({"itemIds": ["thm1", "thm2"]})));

    // Tool group folds main-agent tools; subagent nests its own tool.
    let group = &model.rows[2];
    assert_eq!(group.kind, RenderItemKind::ToolGroup);
    assert_eq!(group.child_keys, vec!["tool:c1".to_string()]);
    assert_eq!(group.meta, Some(json!({"count": 1})));
    let c1 = &model.rows[3];
    assert_eq!(c1.kind, RenderItemKind::Tool);
    assert_eq!(c1.call_id.as_deref(), Some("c1"));
    assert_eq!(c1.title.as_deref(), Some("Run tests"));
    assert_eq!(c1.status.as_deref(), Some("in_progress"));
    assert_eq!(c1.parent_row_key, None);
    let subagent = &model.rows[4];
    assert_eq!(subagent.kind, RenderItemKind::Subagent);
    assert_eq!(subagent.child_keys, vec!["tool:c2".to_string()]);
    let c2 = &model.rows[5];
    assert_eq!(c2.parent_row_key.as_deref(), Some("subagent:sub1"));

    // Stable rowKey / rowHash across rebuilds (FNV-1a over the item without hash).
    let rebuilt = TimelineRenderModel::from_view(&view, None);
    assert_eq!(model.rows, rebuilt.rows);
    for row in &model.rows {
        assert_eq!(row.row_hash.len(), 16);
        assert_eq!(&row.row_hash, &row_hash_of(row));
    }

    // Window dedup keeps the newest N rows.
    let windowed = TimelineRenderModel::from_view(&view, Some(2));
    assert_eq!(
        windowed
            .rows
            .iter()
            .map(|row| row.row_key.as_str())
            .collect::<Vec<_>>(),
        vec!["subagent:sub1", "tool:c2"]
    );
    // JSON contract: camelCase rowKey/rowHash/row fields.
    let value: Value = serde_json::to_value(&model).unwrap();
    assert_eq!(value["rows"][0]["rowKey"], "thinking:thm1");
    assert_eq!(value["rows"][0]["kind"], "thinking");
    assert!(value["rows"][3]["rowHash"].as_str().is_some());
}

#[test]
fn timeline_render_model_golden_cards_for_interactions_and_artifacts() {
    let mut state = ClientState::default();
    let sid = "sess_cards";
    let events = vec![
        event(
            sid,
            "c1",
            1,
            1,
            json!({
                "type": "plan.updated",
                "plan": {"planId": "p1", "kind": "proposed_plan", "status": "active", "explanation": "Plan it",
                         "entries": [{"content": "a", "status": "completed"}]}
            }),
        ),
        event(
            sid,
            "c2",
            1,
            2,
            json!({
                "type": "permission.requested",
                "request": {"requestId": "perm1", "kind": "approval", "title": "Allow edit?",
                            "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}]}
            }),
        ),
        event(
            sid,
            "c3",
            1,
            3,
            json!({
                "type": "question.requested",
                "question": {"requestId": "q1", "title": "Pick", "prompt": "Which one?"}
            }),
        ),
        event(
            sid,
            "c4",
            1,
            4,
            json!({
                "type": "notice",
                "severity": "warning",
                "title": "Heads up",
                "message": "Check this"
            }),
        ),
        event(
            sid,
            "c5",
            1,
            5,
            json!({
                "type": "error.occurred",
                "error": {"id": "err1", "kind": "model", "message": "boom"}
            }),
        ),
    ];
    for item in events {
        apply_event(&mut state, &item);
    }
    let view = view_of(&state, sid);
    let model = TimelineRenderModel::from_view(&view, None);
    let by_key: std::collections::HashMap<&str, &RenderItem> = model
        .rows
        .iter()
        .map(|row| (row.row_key.as_str(), row))
        .collect();
    assert_eq!(by_key["plan:p1"].kind, RenderItemKind::Plan);
    assert_eq!(by_key["plan:p1"].title.as_deref(), Some("proposed_plan"));
    assert_eq!(by_key["plan:p1"].text.as_deref(), Some("Plan it"));
    assert_eq!(by_key["permission:perm1"].kind, RenderItemKind::Permission);
    assert_eq!(
        by_key["permission:perm1"].status.as_deref(),
        Some("pending")
    );
    assert_eq!(by_key["question:q1"].kind, RenderItemKind::Question);
    assert_eq!(by_key["question:q1"].text.as_deref(), Some("Which one?"));
    assert_eq!(by_key["notice:c4"].kind, RenderItemKind::Notice);
    assert_eq!(by_key["notice:c4"].status.as_deref(), Some("warning"));
    assert_eq!(by_key["error:err1"].kind, RenderItemKind::Error);
    assert_eq!(by_key["error:err1"].status.as_deref(), Some("unresolved"));
}

// ---------------------------------------------------------------------------
// 2. Cross-event incremental TimelinePatch (streaming/tool/usage/status/...)
// ---------------------------------------------------------------------------

#[test]
fn timeline_patch_streaming_delta_is_single_append_and_replay_converges() {
    let mut state = ClientState::default();
    let sid = "sess_patch";
    let mut model = TimelineRenderModel::empty(sid, None);
    let mut consumer_rows: Vec<RenderItem> = Vec::new();
    let mut patches: Vec<TimelinePatch> = Vec::new();

    let mut step = |model: &mut TimelineRenderModel,
                    state: &mut ClientState,
                    ev: &berry_protocol::BerryEvent| {
        let patch = model.apply_event(state, ev);
        patch.apply_to_rows(&mut consumer_rows);
        assert_eq!(patch.head_seq, ev.seq.unwrap_or(0));
        assert_eq!(patch.epoch, ev.epoch.unwrap_or(0));
        patches.push(patch.clone());
        patch
    };

    // seq 1: first delta starts the stream row -> Reset(epoch 1) + Streaming row.
    let p1 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p1",
            1,
            1,
            json!({
                "type": "message.delta",
                "stream": {"streamId": "st1", "kind": "text"},
                "offset": 0,
                "delta": "Hello"
            }),
        ),
    );
    assert_eq!(p1.head_seq, 1);
    assert_eq!(p1.cursor.map(|c| c.seq), Some(1));
    assert!(
        p1.ops
            .iter()
            .any(|op| matches!(op, TimelinePatchOp::Reset { epoch: 1, .. }))
    );
    assert!(p1.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::Streaming { item } if item.row_key == "stream:st1" && item.text.as_deref() == Some("Hello")
    )));

    // seq 2: second delta -> exactly one AppendText op (single row, delta only).
    let p2 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p2",
            1,
            2,
            json!({
                "type": "message.delta",
                "stream": {"streamId": "st1", "kind": "text"},
                "offset": 5,
                "delta": " world"
            }),
        ),
    );
    assert_eq!(p2.head_seq, 2);
    assert_eq!(p2.ops.len(), 1, "streaming delta must be one AppendText op");
    match &p2.ops[0] {
        TimelinePatchOp::AppendText {
            row_key,
            delta,
            offset,
            revision,
            ..
        } => {
            assert_eq!(row_key, "stream:st1");
            assert_eq!(delta, " world");
            assert_eq!(*offset, 11);
            assert_eq!(*revision, 0);
        }
        other => panic!("expected AppendText, got {other:?}"),
    }
    let p2_json = serde_json::to_string(&p2).unwrap();
    assert!(p2_json.len() < 400, "delta patch must stay tiny: {p2_json}");
    assert!(!p2_json.contains("First thought"));

    // seq 3: tool.started -> tool group upsert + inline tool row.
    let p3 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p3",
            1,
            3,
            json!({
                "type": "tool.started",
                "tool": {"callId": "c1", "name": "Bash", "kind": "execute", "title": "Run tests"}
            }),
        ),
    );
    assert_eq!(p3.head_seq, 3);
    assert!(p3.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::UpsertItem { item } if item.row_key == "tool_group:main"
    )));
    assert!(p3.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::ToolInline { call_id, item } if call_id == "c1" && item.row_key == "tool:c1"
    )));

    // seq 4: tool.output -> exactly one ToolInline for c1 (no sibling resend).
    let p4 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p4",
            1,
            4,
            json!({
                "type": "tool.output",
                "tool": {"callId": "c1", "output": "ok"}
            }),
        ),
    );
    assert_eq!(p4.ops.len(), 1);
    assert!(matches!(
        &p4.ops[0],
        TimelinePatchOp::ToolInline { call_id, item } if call_id == "c1" && item.text.as_deref() == Some("ok")
    ));

    // seq 5: tool.completed -> still only the tool row (group summary is stable).
    let p5 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p5",
            1,
            5,
            json!({
                "type": "tool.completed",
                "tool": {"callId": "c1"}
            }),
        ),
    );
    assert_eq!(p5.ops.len(), 1);
    assert!(matches!(
        &p5.ops[0],
        TimelinePatchOp::ToolInline { call_id, item } if call_id == "c1" && item.status.as_deref() == Some("completed")
    ));

    // seq 6: usage.updated -> Usage op only (no tree rows).
    let p6 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p6",
            1,
            6,
            json!({
                "type": "usage.updated",
                "usage": {"inputTokens": 100, "outputTokens": 50, "contextTokens": 150}
            }),
        ),
    );
    assert!(p6.ops.iter().all(|op| matches!(
        op,
        TimelinePatchOp::Usage { .. } | TimelinePatchOp::Status { .. }
    )));
    assert!(p6.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::Usage { usage: Some(usage), .. }
            if usage.input_tokens == 100 && usage.output_tokens == 50
    )));

    // seq 7: message.settled -> remove stream row, upsert finalized message.
    let p7 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p7",
            1,
            7,
            json!({
                "type": "message.settled",
                "stream": {"streamId": "st1", "kind": "text"},
                "itemId": "msg1",
                "finalText": "Hello world"
            }),
        ),
    );
    assert!(p7.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::RemoveItem { row_key } if row_key == "stream:st1"
    )));
    assert!(p7.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::UpsertItem { item } if item.row_key == "msg:msg1" && item.text.as_deref() == Some("Hello world")
    )));
    assert!(!p7.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::UpsertItem { item } if item.row_key == "tool:c1"
    )));

    // seq 8: permission.requested -> permission card upsert + Status delta.
    let p8 = step(
        &mut model,
        &mut state,
        &event(
            sid,
            "p8",
            1,
            8,
            json!({
                "type": "permission.requested",
                "request": {"requestId": "perm1", "title": "Allow?", "options": []}
            }),
        ),
    );
    assert!(p8.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::UpsertItem { item } if item.row_key == "permission:perm1"
    )));
    assert!(p8.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::Status { status } if status.summary.permissions_pending == 1
    )));

    // Replaying every patch onto the shell's row list equals the full model rows.
    let model_rows: std::collections::HashMap<&str, &RenderItem> = model
        .rows
        .iter()
        .map(|row| (row.row_key.as_str(), row))
        .collect();
    let replay_rows: std::collections::HashMap<&str, &RenderItem> = consumer_rows
        .iter()
        .map(|row| (row.row_key.as_str(), row))
        .collect();
    assert_eq!(model_rows, replay_rows);
    assert_eq!(model.head_seq, 8);
    assert!(patches.iter().all(|patch| !patch.resync));
    // The patch stream never contains the full row list.
    let total_ops: usize = patches.iter().map(|patch| patch.ops.len()).sum();
    assert!(
        total_ops <= 16,
        "incremental patches must stay small: {total_ops}"
    );
}

#[test]
fn timeline_patch_duplicate_event_is_empty_and_resync_flags_reset() {
    let mut state = ClientState::default();
    let sid = "sess_dup";
    let mut model = TimelineRenderModel::empty(sid, None);
    let ev = event(
        sid,
        "dup1",
        1,
        1,
        json!({
            "type": "message.delta",
            "stream": {"streamId": "st1", "kind": "text"},
            "offset": 0,
            "delta": "hi"
        }),
    );
    model.apply_event(&mut state, &ev);
    let duplicate = model.apply_event(&mut state, &ev);
    assert!(duplicate.ops.is_empty());
    assert!(!duplicate.resync);
    assert_eq!(duplicate.head_seq, 1);

    // Snapshot-required helper produces a NeedsResync change -> Reset patch.
    let changes = berry_client_core::handle_snapshot_required(&mut state, sid, "event_gap");
    let view = view_of(&state, sid);
    let patch = model.apply_changes(&view, &changes);
    assert!(patch.resync);
    assert!(patch.ops.iter().any(|op| matches!(
        op,
        TimelinePatchOp::Reset { reason, .. } if reason.as_deref() == Some("event_gap")
    )));
    assert!(model.rows.is_empty());
}

// ---------------------------------------------------------------------------
// 3. SidebarViewModel golden
// ---------------------------------------------------------------------------

fn sidebar_row(id: &str, title: &str, path: &str) -> SidebarSessionRow {
    SidebarSessionRow {
        id: id.to_string(),
        title: Some(title.to_string()),
        path: Some(path.to_string()),
        machine_id: Some("m1".to_string()),
        flavor: Some("claude".to_string()),
        created_at: 100,
        updated_at: 1_000,
        has_conversation_content: Some(true),
        ..Default::default()
    }
}

#[test]
fn sidebar_view_model_golden_groups_priorities_and_search() {
    let mut permission_row = sidebar_row("perm", "Deploy fix", "/work/app");
    permission_row.active = true;
    permission_row.content_revision = 300;
    permission_row.pending_request_kinds = vec!["permission".to_string()];
    permission_row.pending_requests_count = 1;

    let mut unread_row = sidebar_row("unread", "Fix tests", "/work/app");
    unread_row.content_revision = 200;
    unread_row.read_state = Some(berry_protocol::session_attention::SessionReadStateFields {
        read_revision: 50,
        manual_unread: false,
    });

    let mut pinned_row = sidebar_row("pinned", "Pinned session", "/work/other");
    pinned_row.pinned = true;
    pinned_row.last_user_message_at = Some(50);
    pinned_row.machine_id = Some("m2".to_string());

    let mut duplicate_row = sidebar_row("dup", "Fix tests copy", "/work/app");
    duplicate_row.agent_session_id = Some("agent-1".to_string());
    unread_row.agent_session_id = Some("agent-1".to_string());
    unread_row.active = true;

    let rows = vec![permission_row, unread_row, pinned_row, duplicate_row];
    let params = SidebarParams {
        sort: "summary".to_string(),
        now: Some(10_000),
        manual_unread_given: false,
        ..Default::default()
    };
    let model = SidebarViewModel::build(&rows, &params);

    // Duplicate rows sharing a native agent session id collapse to the active
    // keeper; directory grouping floats the pinned session's group first.
    assert_eq!(
        model
            .rows
            .iter()
            .map(|row| row.id.as_str())
            .collect::<Vec<_>>(),
        vec!["pinned", "perm", "unread"]
    );
    assert_eq!(model.total, 3);
    assert_eq!(model.attention_count, 2);
    assert_eq!(model.unread_count, 2);

    let by_id: std::collections::HashMap<&str, &SidebarRowView> = model
        .rows
        .iter()
        .map(|row| (row.id.as_str(), row))
        .collect();
    assert_eq!(by_id["perm"].attention.as_deref(), Some("permission"));
    assert_eq!(by_id["perm"].priority, 100);
    assert!(by_id["perm"].unread);
    assert_eq!(by_id["unread"].attention.as_deref(), Some("unread"));
    assert_eq!(by_id["unread"].priority, 50);
    assert_eq!(by_id["pinned"].attention, None);
    assert!(by_id["pinned"].pinned);
    assert_eq!(
        by_id["pinned"].group_key.as_deref(),
        Some("m2::/work/other")
    );

    // Directory groups: pinned session floats its group to the top.
    assert_eq!(model.groups.len(), 2);
    assert_eq!(model.groups[0].directory, "/work/other");
    assert_eq!(model.groups[0].session_ids, vec!["pinned"]);
    assert!(model.groups[0].has_pinned_session);
    assert_eq!(model.groups[1].directory, "/work/app");
    assert_eq!(
        model.groups[1].session_ids,
        vec!["perm".to_string(), "unread".to_string()]
    );
    assert_eq!(model.machine_groups.len(), 2);

    // Search: score/matched/highlight spans (char indices) + score ordering.
    let search_params = SidebarParams {
        search_query: "fix".to_string(),
        group_by_directory: false,
        now: Some(10_000),
        ..Default::default()
    };
    let searched = SidebarViewModel::build(&rows, &search_params);
    assert_eq!(searched.total, 2);
    let unread_found = searched
        .rows
        .iter()
        .find(|row| row.id == "unread")
        .expect("unread matches fix");
    assert!(unread_found.matched);
    assert!(unread_found.score.is_some());
    assert_eq!(
        unread_found.title_highlight,
        vec![TextSpan { start: 0, end: 3 }]
    );
    assert!(
        searched
            .rows
            .iter()
            .all(|row| row.matched && row.score.is_some())
    );

    // Working lens keeps only rows with foreground work / selected.
    let working = SidebarViewModel::build(
        &rows,
        &SidebarParams {
            working_only: true,
            selected_id: Some("pinned".to_string()),
            ..Default::default()
        },
    );
    assert!(working.rows.iter().any(|row| row.id == "pinned"));
    assert!(working.rows.iter().all(|row| row.id != "perm"));
}

#[test]
fn sidebar_static_json_api_roundtrips() {
    let rows = vec![
        json!({"id": "s1", "title": "Alpha", "active": true, "contentRevision": 5}),
        json!({"id": "s2", "title": "Beta", "pinned": true}),
    ];
    let params = json!({"sort": "summary", "searchQuery": "alp"});
    let out = api::sidebar_view_json(&Value::Array(rows).to_string(), Some(&params.to_string()))
        .expect("sidebar JSON");
    let value: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(value["rows"][0]["id"], "s1");
    assert_eq!(value["rows"][0]["titleHighlight"][0]["start"], 0);
    assert_eq!(value["rows"][0]["titleHighlight"][0]["end"], 3);
    assert_eq!(value["total"], 1);
}

// ---------------------------------------------------------------------------
// 4. ComposerCapabilityModel golden
// ---------------------------------------------------------------------------

#[test]
fn composer_capability_model_golden_linkage_and_budget() {
    let mut state = ClientState::default();
    let sid = "sess_composer";
    let events = vec![
        event(
            sid,
            "cfg1",
            1,
            1,
            json!({
                "type": "session.config.changed",
                "config": {
                    "agent": "claude",
                    "model": "claude-opus-4",
                    "reasoningEffort": "high",
                    "permissionMode": "acceptEdits",
                    "interactionMode": "default",
                    "contextWindow": 200000
                }
            }),
        ),
        event(
            sid,
            "use1",
            1,
            2,
            json!({
                "type": "usage.updated",
                "usage": {"inputTokens": 100000, "outputTokens": 50000, "contextTokens": 150000}
            }),
        ),
    ];
    for item in events {
        apply_event(&mut state, &item);
    }
    let view = view_of(&state, sid);
    let models: Vec<ModelInfo> = serde_json::from_value(json!([
        {
            "id": "claude-opus-4",
            "name": "Claude Opus 4",
            "provider": "anthropic",
            "agents": ["claude"],
            "reasoningEffortOptions": ["high", "low", "medium", "max"],
            "defaultReasoningEffort": "medium",
            "contextWindow": 200000
        },
        {
            "id": "codex-only",
            "agents": ["codex"],
            "reasoningEffortOptions": ["high"]
        }
    ]))
    .unwrap();
    let model = ComposerCapabilityModel::from_view(&view, &models, None);

    assert_eq!(model.agent.as_deref(), Some("claude"));
    assert_eq!(model.agent_label.as_deref(), Some("Claude"));
    assert_eq!(model.model.as_deref(), Some("claude-opus-4"));
    assert_eq!(model.effort.as_deref(), Some("high"));
    assert_eq!(model.effort_wire_field.as_deref(), Some("effort"));
    assert_eq!(model.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(model.interaction_mode.as_deref(), Some("default"));
    assert!(model.can_change_model);
    assert!(model.can_effort);
    assert!(!model.can_reasoning_effort);
    assert!(model.can_steer);

    let control = |id: &str| {
        model
            .controls
            .iter()
            .find(|control| control.id == id)
            .unwrap_or_else(|| panic!("missing control {id}"))
    };
    let model_control = control("model");
    assert_eq!(
        model_control
            .options
            .iter()
            .map(|option| option.value.as_str())
            .collect::<Vec<_>>(),
        vec!["claude-opus-4"]
    );
    assert_eq!(model_control.selected.as_deref(), Some("claude-opus-4"));
    assert_eq!(model_control.linked_to, vec!["agent".to_string()]);
    let effort_control = control("effort");
    assert_eq!(
        effort_control
            .options
            .iter()
            .map(|option| option.value.as_str())
            .collect::<Vec<_>>(),
        vec!["low", "medium", "high", "max"]
    );
    assert_eq!(effort_control.linked_to, vec!["model".to_string()]);
    assert_eq!(
        control("permissionMode")
            .options
            .iter()
            .map(|option| option.value.as_str())
            .collect::<Vec<_>>(),
        vec![
            "default",
            "acceptEdits",
            "auto",
            "bypassPermissions",
            "plan"
        ]
    );

    let budget = &model.context_window;
    assert_eq!(budget.used_tokens, 150_000);
    assert_eq!(budget.window_tokens, Some(200_000));
    assert_eq!(budget.remaining_tokens, Some(50_000));
    assert_eq!(budget.percent, Some(75.0));
    assert_eq!(budget.severity, "warning");
    assert_eq!(budget.label_code, "composer.contextWindow");
    assert_eq!(
        budget.label_params,
        json!({"usedTokens": 150000, "windowTokens": 200000, "remainingTokens": 50000, "percent": 75.0})
    );
    assert!(!budget.compact_suggested);

    // Budget thresholds: >=80 suggests compact, >=90 critical.
    let high = context_window_budget(920, Some(1_000));
    assert_eq!(high.percent, Some(92.0));
    assert_eq!(high.severity, "critical");
    assert!(high.compact_suggested);
    assert_eq!(context_window_budget(100, None).severity, "unknown");

    // Profile capabilities override flavor registry (e.g. runtime reports effort=false).
    let profile: berry_protocol::flavors::AgentCapabilities =
        serde_json::from_value(json!({"modelChange": true, "effort": false, "reasoningEffort": true, "steer": false, "permissionModes": ["default"]}))
            .unwrap();
    let overridden = ComposerCapabilityModel::from_view(&view, &models, Some(&profile));
    assert!(overridden.can_reasoning_effort);
    assert!(!overridden.can_effort);
    assert!(!overridden.can_steer);
    assert_eq!(
        overridden
            .controls
            .iter()
            .find(|control| control.id == "permissionMode")
            .unwrap()
            .options
            .len(),
        1
    );
}

// ---------------------------------------------------------------------------
// 5. InteractionPresenter golden (ACP optionId + allow-always)
// ---------------------------------------------------------------------------

#[test]
fn interaction_presenter_golden_permission_question_plan() {
    let mut state = ClientState::default();
    let sid = "sess_interact";
    let events = vec![
        event(
            sid,
            "i1",
            1,
            1,
            json!({
                "type": "permission.requested",
                "request": {
                    "requestId": "perm1",
                    "turnId": "t1",
                    "toolCallId": "call_9",
                    "kind": "approval",
                    "title": "Allow edit?",
                    "description": "Edit src/main.rs",
                    "input": {"path": "src/main.rs"},
                    "options": [
                        {"optionId": "opt-allow-once", "name": "Allow once", "kind": "allow_once"},
                        {"optionId": "opt-allow-always", "name": "Always allow", "kind": "allow_always"},
                        {"optionId": "opt-reject-once", "name": "Reject", "kind": "reject_once"}
                    ]
                }
            }),
        ),
        event(
            sid,
            "i2",
            1,
            2,
            json!({
                "type": "question.requested",
                "question": {
                    "requestId": "q1",
                    "turnId": "t1",
                    "title": "Choose",
                    "prompt": "Which target?",
                    "isBlocking": true,
                    "fields": [
                        {"question": "Which target?", "type": "select", "options": ["staging", "prod"]},
                        {"question": "Notes", "type": "text", "required": false}
                    ]
                }
            }),
        ),
        event(
            sid,
            "i3",
            1,
            3,
            json!({
                "type": "plan.updated",
                "plan": {
                    "planId": "p1",
                    "kind": "proposed_plan",
                    "status": "active",
                    "explanation": "Ship it",
                    "entries": [
                        {"id": "e1", "content": "Step one", "status": "completed", "priority": "high"},
                        {"id": "e2", "content": "Step two", "status": "in_progress"},
                        {"id": "e3", "content": "Step three"}
                    ]
                }
            }),
        ),
    ];
    for item in events {
        apply_event(&mut state, &item);
    }
    let view = view_of(&state, sid);
    let presenter = InteractionPresenter::from_view(&view);
    assert_eq!(presenter.pending_permissions, 1);
    assert_eq!(presenter.pending_questions, 1);
    assert!(presenter.has_blocking_prompt);
    assert_eq!(presenter.cards.len(), 3);
    assert_eq!(
        presenter
            .cards
            .iter()
            .map(|card| card.kind.as_str())
            .collect::<Vec<_>>(),
        vec!["permission", "question", "plan"]
    );

    let permission = presenter.cards[0].permission.as_ref().unwrap();
    assert_eq!(permission.title, "Allow edit?");
    assert_eq!(permission.summary, "Edit src/main.rs");
    assert_eq!(
        permission.default_option_id.as_deref(),
        Some("opt-allow-once")
    );
    assert_eq!(
        permission.allow_always_option_id.as_deref(),
        Some("opt-allow-always")
    );
    assert_eq!(
        permission
            .options
            .iter()
            .map(|option| (
                option.option_id.as_str(),
                option.allow_always,
                option.recommended
            ))
            .collect::<Vec<_>>(),
        vec![
            ("opt-allow-once", false, true),
            ("opt-allow-always", true, false),
            ("opt-reject-once", false, false)
        ]
    );

    // ACP optionId matching: exact id > kind > alias > case-insensitive id.
    let request: PermissionRequestRecord = serde_json::from_value(json!({
        "requestId": "perm1",
        "options": [
            {"optionId": "opt-allow-once", "name": "Allow once", "kind": "allow_once"},
            {"optionId": "opt-allow-always", "name": "Always allow", "kind": "allow_always"},
            {"optionId": "opt-reject-once", "name": "Reject", "kind": "reject_once"}
        ]
    }))
    .unwrap();
    assert_eq!(
        match_permission_option(&request, "opt-allow-always").as_deref(),
        Some("opt-allow-always")
    );
    assert_eq!(
        match_permission_option(&request, "allow").as_deref(),
        Some("opt-allow-once")
    );
    assert_eq!(
        match_permission_option(&request, "always").as_deref(),
        Some("opt-allow-always")
    );
    assert_eq!(
        match_permission_option(&request, "reject").as_deref(),
        Some("opt-reject-once")
    );
    assert_eq!(
        match_permission_option(&request, "OPT-REJECT-ONCE").as_deref(),
        Some("opt-reject-once")
    );
    assert_eq!(match_permission_option(&request, "nope"), None);
    assert_eq!(
        derive_allow_always(&request).as_deref(),
        Some("opt-allow-always")
    );
    // No allow_always option -> no session grant derivation.
    let no_always: PermissionRequestRecord = serde_json::from_value(json!({
        "requestId": "perm2",
        "options": [{"optionId": "allow", "name": "Allow", "kind": "allow_once"}]
    }))
    .unwrap();
    assert_eq!(derive_allow_always(&no_always), None);

    let question = presenter.cards[1].question.as_ref().unwrap();
    assert_eq!(question.title, "Choose");
    assert_eq!(question.prompt, "Which target?");
    assert_eq!(question.fields.len(), 2);
    assert_eq!(question.fields[0].options, vec!["staging", "prod"]);
    assert!(question.blocking);

    let plan = presenter.cards[2].plan.as_ref().unwrap();
    assert_eq!(plan.completed, 1);
    assert_eq!(plan.in_progress, 1);
    assert_eq!(plan.pending, 1);
    assert_eq!(plan.summary.as_deref(), Some("Ship it"));
    assert_eq!(plan.entries.len(), 3);
}

// ---------------------------------------------------------------------------
// 6. DraftsOutboxPresenter / TurnView / PromptWait golden
// ---------------------------------------------------------------------------

#[test]
fn drafts_outbox_turn_and_wait_golden() {
    let mut state = ClientState::default();
    let sid = "sess_drafts";
    let events = vec![
        event(
            sid,
            "w1",
            1,
            1,
            json!({
                "type": "prompt.wait_changed",
                "waiting": true,
                "reason": "machine_capacity",
                "since": 1000,
                "machineBusy": 3,
                "machineCapacity": 4
            }),
        ),
        event(
            sid,
            "w2",
            1,
            2,
            json!({
                "type": "prompt.queued",
                "clientMessageId": "cm1",
                "localId": "l1",
                "text": "queued prompt"
            }),
        ),
    ];
    for item in events {
        apply_event(&mut state, &item);
    }
    let view = view_of(&state, sid);
    let drafts = vec![
        DraftDto {
            id: "d1".to_string(),
            session_id: sid.to_string(),
            text: "draft text".to_string(),
            attachments: vec![AttachmentRef {
                file_id: "f1".to_string(),
                filename: Some("spec.pdf".to_string()),
                mime: Some("application/pdf".to_string()),
                size: Some(42),
                download_token: None,
            }],
            created_at: 800,
            updated_at: 900,
        },
        DraftDto {
            id: "other".to_string(),
            session_id: "other_session".to_string(),
            text: "ignored".to_string(),
            attachments: Vec::new(),
            created_at: 1,
            updated_at: 1,
        },
    ];
    let outbox = vec![
        berry_client_core::OutboxEntry {
            session_id: sid.to_string(),
            prompt: "queued prompt".to_string(),
            client_message_id: "cm1".to_string(),
            command_id: None,
            created_at: 1_000,
            attempts: 2,
            last_error: Some("network".to_string()),
            attachments: Vec::new(),
        },
        berry_client_core::OutboxEntry {
            session_id: sid.to_string(),
            prompt: "old".to_string(),
            client_message_id: "cm_old".to_string(),
            command_id: None,
            created_at: 500,
            attempts: 0,
            last_error: None,
            attachments: Vec::new(),
        },
    ];
    let mut presenter = DraftsOutboxPresenter::from_view(&view, &drafts, &outbox, Some(5_000));
    assert_eq!(presenter.drafts.len(), 1);
    assert_eq!(presenter.drafts[0].id, "d1");
    assert_eq!(presenter.drafts[0].attachments[0].file_id, "f1");

    assert_eq!(presenter.turn.state, "queued");
    assert!(presenter.prompt_wait.waiting);
    assert_eq!(
        presenter.prompt_wait.reason.as_deref(),
        Some("machine_capacity")
    );
    assert_eq!(presenter.prompt_wait.machine_busy, Some(3));
    assert_eq!(presenter.prompt_wait.machine_capacity, Some(4));
    assert_eq!(
        presenter.prompt_wait.capacity_label,
        Some(CodeParams {
            code: "composer.machineCapacity".to_string(),
            params: json!({"busy": 3, "capacity": 4}),
        })
    );
    assert_eq!(presenter.turn.queued_prompts, 1);
    assert_eq!(presenter.queued_prompts.len(), 1);
    assert_eq!(presenter.queued_prompts[0].status, "queued");

    // Outbox backoff: attempts=2 -> retrying, 2s delay, nextRetryAt = created + 2s.
    assert_eq!(outbox_retry_delay_ms(0), 0);
    assert_eq!(outbox_retry_delay_ms(1), 1_000);
    assert_eq!(outbox_retry_delay_ms(2), 2_000);
    assert_eq!(outbox_retry_delay_ms(20), 60_000);
    assert_eq!(presenter.outbox.len(), 2);
    let retrying = presenter
        .outbox
        .iter()
        .find(|entry| entry.client_message_id == "cm1")
        .unwrap();
    assert_eq!(retrying.state, "retrying");
    assert_eq!(retrying.retry_delay_ms, 2_000);
    assert_eq!(retrying.next_retry_at, Some(3_000));
    assert_eq!(retrying.prompt_status.as_deref(), Some("queued"));
    let pending = presenter
        .outbox
        .iter()
        .find(|entry| entry.client_message_id == "cm_old")
        .unwrap();
    assert_eq!(pending.state, "pending");
    assert_eq!(pending.next_retry_at, None);

    // Local draft edits: upsert, update, then empty clears it.
    presenter.set_draft("d2", "local draft", Vec::new(), 6_000);
    assert_eq!(presenter.drafts.len(), 2);
    presenter.set_draft("d2", "local draft v2", Vec::new(), 6_500);
    assert_eq!(presenter.drafts.len(), 2);
    assert_eq!(
        presenter
            .drafts
            .iter()
            .find(|draft| draft.id == "d2")
            .unwrap()
            .text,
        "local draft v2"
    );
    presenter.set_draft("d2", "", Vec::new(), 7_000);
    assert!(presenter.drafts.iter().all(|draft| draft.id != "d2"));

    // prompt.consumed reconciles the outbox row as delivered.
    let consumed = event(
        sid,
        "w3",
        1,
        3,
        json!({"type": "prompt.consumed", "clientMessageId": "cm1"}),
    );
    apply_event(&mut state, &consumed);
    let view_after = view_of(&state, sid);
    let prompts: Vec<_> = view_after.prompts.clone();
    let removed = presenter.reconcile_prompts(&prompts);
    assert_eq!(removed, vec!["cm1".to_string()]);
    assert_eq!(presenter.delivered_prompts, vec!["cm1".to_string()]);
    assert_eq!(presenter.outbox.len(), 1);

    // Active turn -> running TurnView with elapsed time and phase.
    let turn = turn_event(
        sid,
        "t1",
        1,
        4,
        "turn_1",
        json!({"type": "turn.started", "model": "claude-opus-4"}),
    );
    apply_event(&mut state, &turn);
    let view_running = view_of(&state, sid);
    let turn_view = TurnView::from_view(&view_running, Some(5_000));
    assert_eq!(turn_view.state, "running");
    assert!(turn_view.active);
    assert_eq!(turn_view.turn_id.as_deref(), Some("turn_1"));
    assert_eq!(turn_view.model.as_deref(), Some("claude-opus-4"));
    assert_eq!(turn_view.phase.as_deref(), Some("thinking"));
    assert_eq!(turn_view.started_at, Some(1_004));
    assert_eq!(turn_view.elapsed_ms, Some(3_996));

    // prompt.wait_changed with waiting=false clears the wait.
    let cleared = event(
        sid,
        "w4",
        1,
        5,
        json!({"type": "prompt.wait_changed", "waiting": false}),
    );
    apply_event(&mut state, &cleared);
    let view_cleared = view_of(&state, sid);
    let cleared_presenter = DraftsOutboxPresenter::from_view(&view_cleared, &[], &[], Some(5_000));
    assert!(!cleared_presenter.prompt_wait.waiting);
    assert_eq!(cleared_presenter.prompt_wait.reason, None);
}

// ---------------------------------------------------------------------------
// 7. PushDecoder golden (berry-push-v1 E2E + DeepLink)
// ---------------------------------------------------------------------------

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(ALPHABET[((triple >> 18) & 0x3f) as usize] as char);
        out.push(ALPHABET[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn encrypt_for_test(key: &[u8; 32], nonce: &[u8; 12], plaintext: &[u8]) -> String {
    use aes_gcm::aead::consts::U12;
    use aes_gcm::aead::{Aead, KeyInit, Payload};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    let key = Key::<Aes256Gcm>::from(*key);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::<U12>::from(*nonce);
    let mut raw = nonce.to_vec();
    raw.extend(
        cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: plaintext,
                    aad: PUSH_ENVELOPE_AAD,
                },
            )
            .unwrap(),
    );
    base64_encode(&raw)
}

#[test]
fn push_decoder_golden_envelope_and_deep_link() {
    let key = [7u8; 32];
    let key_b64 = base64_encode(&key);
    let payload = json!({
        "type": "permission-request",
        "sessionId": "sess-1",
        "sessionName": "Fix the tests",
        "url": "/sessions/sess-1",
        "title": "Approval needed",
        "body": "Allow edit?",
        "severity": "warning",
        "contractVersion": "1",
        "requestId": "req-9"
    });
    let envelope = encrypt_for_test(&key, &[3u8; 12], payload.to_string().as_bytes());
    let decoder = PushDecoder::from_base64(&key_b64).unwrap();
    let decoded = decoder.decode(&envelope).unwrap();
    assert_eq!(decoded.payload.kind, "permission-request");
    assert_eq!(decoded.payload.session_id, "sess-1");
    assert_eq!(
        decoded.payload.session_name.as_deref(),
        Some("Fix the tests")
    );
    assert_eq!(decoded.payload.title.as_deref(), Some("Approval needed"));
    assert_eq!(decoded.payload.request_id.as_deref(), Some("req-9"));
    assert_eq!(
        decoded.route,
        DeepLinkRoute::Session {
            session_id: "sess-1".to_string(),
            request_id: Some("req-9".to_string()),
            url: Some("/sessions/sess-1".to_string()),
        }
    );

    // DeepLink routing variants.
    assert_eq!(
        route_deep_link("/sessions/abc", None, None),
        DeepLinkRoute::Session {
            session_id: "abc".to_string(),
            request_id: None,
            url: Some("/sessions/abc".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("berry://session/abc?requestId=r1", None, None,),
        DeepLinkRoute::Session {
            session_id: "abc".to_string(),
            request_id: Some("r1".to_string()),
            url: Some("berry://session/abc?requestId=r1".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("https://berry.ucyy.cn/sessions/xyz#top", None, None),
        DeepLinkRoute::Session {
            session_id: "xyz".to_string(),
            request_id: None,
            url: Some("https://berry.ucyy.cn/sessions/xyz#top".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("/settings?section=devices", None, None),
        DeepLinkRoute::Settings {
            section: Some("devices".to_string()),
        }
    );
    assert_eq!(
        route_deep_link("", Some("fallback"), None),
        DeepLinkRoute::Session {
            session_id: "fallback".to_string(),
            request_id: None,
            url: None,
        }
    );
    assert_eq!(
        route_deep_link("bogus://nowhere", None, None),
        DeepLinkRoute::Unknown {
            url: "bogus://nowhere".to_string()
        }
    );

    // Error paths.
    assert!(matches!(
        PushDecoder::from_base64("AAAA"),
        Err(PushDecodeError::InvalidKey { .. })
    ));
    assert!(matches!(
        decoder.decode_raw("not base64!!"),
        Err(PushDecodeError::InvalidBase64 { .. })
    ));
    assert!(matches!(
        decoder.decode_raw(&base64_encode(&[0u8; 8])),
        Err(PushDecodeError::Truncated { len: 8 })
    ));
    assert!(matches!(
        decoder.decode_raw(&"A".repeat(PUSH_MAX_ENVELOPE_BASE64_LEN + 1)),
        Err(PushDecodeError::TooLarge { .. })
    ));
    let mut tampered = decode_base64_standard(&envelope).unwrap();
    *tampered.last_mut().unwrap() ^= 0x01;
    assert!(matches!(
        decoder.decode_raw(&base64_encode(&tampered)),
        Err(PushDecodeError::DecryptFailed)
    ));
    let other_decoder = PushDecoder::new([8u8; 32]);
    assert!(matches!(
        other_decoder.decode_envelope(&envelope),
        Err(PushDecodeError::DecryptFailed)
    ));

    // JSON API round-trip.
    let decoded_json = api::push_decode_json(&key_b64, &envelope).unwrap();
    let decoded_value: Value = serde_json::from_str(&decoded_json).unwrap();
    assert_eq!(decoded_value["payload"]["sessionId"], "sess-1");
    assert_eq!(decoded_value["route"]["kind"], "session");
    assert_eq!(decoded_value["route"]["sessionId"], "sess-1");
}
