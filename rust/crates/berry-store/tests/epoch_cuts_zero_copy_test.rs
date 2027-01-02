//! Berry 2.2 `W1-03`: zero-copy `epoch_cuts` fork/rewind integration tests.
//!
//! Real MySQL; each test skips when `BERRY_TEST_MYSQL_URL` is unset (the
//! shared `common::TempDb` convention).

mod common;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, EventBatchKind, EventCursor, EventSource, GoalRecord,
    GoalStatus, StreamRef, ToolCallRecord,
};
use berry_store::{MessageCut, NewMessage, NewSession, Store, StoreError};
use common::TempDb;
use serde_json::{Value, json};
use sqlx::QueryBuilder;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";
const T: i64 = 1_700_000_000_000;

fn event(sid: &str, id: &str, at: i64, payload: BerryEventPayload) -> BerryEvent {
    let mut ev = BerryEvent::new(id, sid, Channel::State, payload);
    ev.timestamp = at;
    ev.turn_id = Some("turn-1".into());
    ev.source = EventSource::default();
    ev
}

fn turn_started(sid: &str, id: &str, at: i64) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: Some("glm-5.4".into()),
            attempt: Some(1),
        },
    )
}

fn message_settled(sid: &str, id: &str, at: i64, text: &str) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text("s1"),
            item_id: Some("item-1".into()),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        },
    )
}

fn message_delta(sid: &str, id: &str, at: i64, stream: &str, delta: &str) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text(stream),
            offset: 0,
            delta: delta.to_string(),
            revision: None,
        },
    )
}

fn thinking_delta(sid: &str, id: &str, at: i64, stream: &str, delta: &str) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::ThinkingDelta {
            stream: StreamRef::text(stream),
            offset: 0,
            delta: delta.to_string(),
            revision: None,
        },
    )
}

fn thinking_settled(sid: &str, id: &str, at: i64, stream: &str, text: &str) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::ThinkingSettled {
            stream: StreamRef::text(stream),
            item_id: Some("think-1".into()),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        },
    )
}

fn tool_started(sid: &str, id: &str, at: i64, call_id: &str, command: &str) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::ToolStarted {
            tool: ToolCallRecord {
                call_id: call_id.to_string(),
                name: Some("Bash".into()),
                input: Some(json!({"command": command})),
                ..Default::default()
            },
        },
    )
}

fn tool_completed(sid: &str, id: &str, at: i64, call_id: &str, output: &str) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::ToolCompleted {
            tool: ToolCallRecord {
                call_id: call_id.to_string(),
                output: Some(json!({"output": output})),
                ..Default::default()
            },
        },
    )
}

fn goal_event(sid: &str, id: &str, at: i64) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::GoalUpdated {
            goal: GoalRecord {
                goal_id: "g-1".into(),
                objective: "zero-copy goal".into(),
                status: GoalStatus::Active,
                ..Default::default()
            },
        },
    )
}

fn artifact_file(sid: &str, id: &str, at: i64) -> BerryEvent {
    event(
        sid,
        id,
        at,
        BerryEventPayload::ArtifactFile {
            file_id: "file_abc".into(),
            filename: "report.pdf".into(),
            mime_type: "application/pdf".into(),
            size: 42,
            sha256: Some("0".repeat(64)),
            title: Some("Report".into()),
            caption: Some("see file".into()),
            expires_at: None,
            call_id: Some("a".into()),
            display_mode: None,
            width: None,
            height: None,
            duration_ms: None,
            poster_file_id: None,
        },
    )
}

async fn create(store: &Store, id: &str) {
    store
        .create_session(NewSession {
            id: Some(id.to_string()),
            namespace: Some("ns-w1".into()),
            machine_id: Some("m-1".into()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");
}

async fn append_all(store: &Store, sid: &str, events: Vec<BerryEvent>) {
    for ev in events {
        store.append_event(sid, ev).await.expect("append event");
    }
}

#[allow(clippy::too_many_arguments)]
async fn add_message(
    store: &Store,
    id: &str,
    sid: &str,
    seq: i64,
    local: Option<&str>,
    role: &str,
    content: Value,
    created_at: i64,
) {
    store
        .insert_message(NewMessage {
            id: id.to_string(),
            session_id: sid.to_string(),
            seq,
            local_id: local.map(str::to_string),
            role: Some(role.to_string()),
            content,
            created_at,
        })
        .await
        .expect("insert message");
}

#[tokio::test]
async fn zero_copy_fork_serves_all_event_read_paths_projection_search_and_attachments() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "zc-src").await;
    store
        .set_session_modes("zc-src", Some("plan"), Some("default"))
        .await
        .unwrap();
    append_all(
        store,
        "zc-src",
        vec![
            turn_started("zc-src", "e-ts", T + 1000),
            goal_event("zc-src", "e-goal", T + 1100),
            tool_started("zc-src", "e-tool-start", T + 1200, "a", "ls"),
            tool_completed("zc-src", "e-tool-done", T + 1300, "a", "/"),
            thinking_delta("zc-src", "e-th-delta", T + 1400, "th1", "think"),
            thinking_settled("zc-src", "e-th-set", T + 1500, "th1", "think"),
            message_settled("zc-src", "e-msg-set", T + 2000, "answer text"),
            message_delta("zc-src", "e-msg-delta", T + 2100, "s2", "live"),
            artifact_file("zc-src", "e-file", T + 2200),
        ],
    )
    .await;
    add_message(
        store,
        "m1",
        "zc-src",
        1,
        Some("l1"),
        "user",
        json!({
            "type": "text",
            "text": "引用 /sessions/sess-cited-1 零复制历史",
            "attachments": [{
                "fileId": "file_abc",
                "filename": "report.pdf",
                "mime": "application/pdf",
                "size": 42
            }]
        }),
        T + 1700,
    )
    .await;
    add_message(
        store,
        "m2",
        "zc-src",
        2,
        None,
        "assistant",
        json!({"type": "text", "text": "after cutoff"}),
        T + 3000,
    )
    .await;

    let src_positions = store.visible_event_positions("zc-src", 0).await.unwrap();
    let src_content_after = store
        .count_content_events_after("zc-src", 0, 0)
        .await
        .unwrap();

    let fork = store
        .fork_session("zc-src", Some("zc-fork".into()), None, None)
        .await
        .expect("fork");
    assert_eq!(fork.last_seq, 9);
    // Zero physical copy of history.
    assert_eq!(store.count_events("zc-fork").await.unwrap(), 0);
    let cuts = store.list_epoch_cuts("zc-fork").await.unwrap();
    assert_eq!(cuts.len(), 1);
    assert_eq!(cuts[0].operation, "fork");
    assert_eq!(cuts[0].parent_session_id, "zc-src");
    assert_eq!(cuts[0].cutoff_seq, 9);

    // list_events + pagination after=Some across the lineage slice.
    let page1 = store.list_events("zc-fork", None, 2).await.unwrap();
    assert_eq!(page1.kind, EventBatchKind::Events);
    assert_eq!(
        page1
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert!(page1.has_more);
    assert_eq!(page1.events[0].epoch, Some(0));
    assert_eq!(page1.events[0].session_id, "zc-fork");
    assert_eq!(page1.events[0].origin, Some(berry_protocol::Origin::Replay));
    let cursor = page1.next_cursor.unwrap();
    let page2 = store.list_events("zc-fork", Some(cursor), 3).await.unwrap();
    assert_eq!(
        page2
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![3, 4, 5]
    );
    let page3 = store
        .list_events("zc-fork", page2.next_cursor, 10)
        .await
        .unwrap();
    assert_eq!(
        page3
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![6, 7, 8, 9]
    );
    assert!(!page3.has_more);
    assert_eq!(page3.events[1].event_id, "e-msg-set");

    let all = store
        .list_events_with_lineage("zc-fork", 100)
        .await
        .unwrap();
    assert_eq!(all.len(), 9);
    assert_eq!(all[8].seq, Some(9));
    assert_eq!(all[8].origin, Some(berry_protocol::Origin::Replay));

    let recent = store.list_recent_events("zc-fork", 2).await.unwrap();
    assert_eq!(
        recent.iter().map(|e| e.seq.unwrap()).collect::<Vec<_>>(),
        vec![8, 9]
    );

    // Transcript, tool, reasoning and unread reads.
    let tools = store
        .list_transcript_events(
            "zc-fork",
            0,
            berry_store::TranscriptKinds::Tools,
            T,
            None,
            100,
        )
        .await
        .unwrap();
    assert_eq!(tools.iter().map(|r| r.seq).collect::<Vec<_>>(), vec![4, 3]);
    let tool_asc = store
        .list_transcript_events_by_seq(
            "zc-fork",
            0,
            berry_store::TranscriptKinds::Tools,
            None,
            None,
            false,
            100,
        )
        .await
        .unwrap();
    assert_eq!(
        tool_asc.iter().map(|r| r.seq).collect::<Vec<_>>(),
        vec![3, 4]
    );
    assert_eq!(
        store
            .list_tool_boundary_seqs("zc-fork", 0, None, None, false, 10)
            .await
            .unwrap(),
        vec![3, 4]
    );
    let lookback = store
        .list_tool_call_events_before("zc-fork", 0, "a", 9, 10)
        .await
        .unwrap();
    assert_eq!(
        lookback.iter().map(|r| r.seq).collect::<Vec<_>>(),
        vec![3, 4]
    );
    let lookback_many = store
        .list_tool_call_events_before_many("zc-fork", 0, &[("a".to_string(), 9)], 10)
        .await
        .unwrap();
    assert_eq!(
        lookback_many
            .get("a")
            .unwrap()
            .iter()
            .map(|r| r.seq)
            .collect::<Vec<_>>(),
        vec![3, 4]
    );
    assert_eq!(
        store
            .thinking_stream_started_at("zc-fork", 0, "th1", 6)
            .await
            .unwrap(),
        Some(T + 1400)
    );
    let latest = store
        .latest_reasoning_settled_seqs("zc-fork", 0, &["th1".to_string()])
        .await
        .unwrap();
    assert_eq!(latest.get("th1"), Some(&6));
    assert_eq!(
        store
            .count_content_events_after("zc-fork", 0, 0)
            .await
            .unwrap(),
        src_content_after
    );
    let batch = store
        .count_content_events_after_batch(&[
            ("zc-fork".to_string(), 0, 0),
            ("zc-src".to_string(), 0, 0),
        ])
        .await
        .unwrap();
    assert_eq!(batch.get("zc-fork"), Some(&src_content_after));
    assert_eq!(batch.get("zc-src"), Some(&src_content_after));
    assert_eq!(
        store.visible_event_positions("zc-fork", 0).await.unwrap(),
        src_positions
    );

    // Active streams and consistent snapshot see the inherited log.
    let active = store.active_streams("zc-fork", 0).await.unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].stream_id, "s2");
    assert_eq!(active[0].text, "live");
    let snap = store
        .read_consistent_snapshot("zc-fork", false, 50)
        .await
        .unwrap()
        .expect("snapshot");
    assert_eq!(snap.recent_events.len(), 9);
    assert_eq!(snap.recent_events[0].epoch, Some(0));
    assert_eq!(snap.recent_events[8].event_id, "e-file");
    assert_eq!(snap.cursor, EventCursor::new(0, 9));
    assert_eq!(snap.active_streams.len(), 1);
    assert_eq!(
        snap.state.goal.as_ref().map(|g| g.objective.as_str()),
        Some("zero-copy goal")
    );
    assert_eq!(snap.state.files.len(), 1);
    assert_eq!(snap.state.files[0].file_id, "file_abc");
    assert_eq!(
        snap.state.mode.as_ref().unwrap().permission_mode.as_deref(),
        Some("plan")
    );
    assert_eq!(snap.state.tools.len(), 1);
    assert_eq!(snap.state.tools[0].call_id, "a");

    // The cloned projection equals rebuilding the logical child log.
    let state = store.get_session_state("zc-fork").await.unwrap().unwrap();
    let rebuilt = store.rebuild_session_state("zc-fork").await.unwrap();
    assert_eq!(
        serde_json::to_value(&state).unwrap(),
        serde_json::to_value(&rebuilt).unwrap()
    );

    // Messages/search/attachments/citations survive the fork.
    let messages = store.list_messages("zc-fork", 50, None).await.unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0].seq, 1);
    assert_ne!(messages[0].id, "m1");
    assert_eq!(messages[0].content["attachments"][0]["fileId"], "file_abc");
    assert!(
        messages[0].content["text"]
            .as_str()
            .unwrap()
            .contains("/sessions/sess-cited-1")
    );
    let hits = store
        .search_messages("零复制", Some("zc-fork"), None, 10)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, "zc-fork");
    assert_eq!(hits[0].message_id, messages[0].id);

    // Idempotency: re-sending an inherited event id deduplicates instead of
    // inserting a duplicate logical row.
    let dup = store
        .append_event(
            "zc-fork",
            message_delta("zc-fork", "e-msg-set", T + 2000, "s1", "retry"),
        )
        .await
        .unwrap();
    // Payload differs from settled event but the id still belongs to the
    // lineage; dedup keeps the first stored event.
    assert!(dup.deduplicated);
    assert_eq!(dup.event.seq, Some(7));
    assert_eq!(dup.event.epoch, Some(0));
    assert_eq!(store.count_events("zc-fork").await.unwrap(), 0);

    // A fresh append gets seq 10 in epoch 0 and stays live.
    let fresh = store
        .append_event(
            "zc-fork",
            message_delta("zc-fork", "zc-new", T + 9000, "s1", "new"),
        )
        .await
        .unwrap();
    assert!(!fresh.deduplicated);
    assert_eq!(fresh.event.seq, Some(10));
    assert_eq!(fresh.event.epoch, Some(0));
    assert_eq!(store.count_events("zc-fork").await.unwrap(), 1);
    let listed = store.list_events("zc-fork", None, 20).await.unwrap();
    assert_eq!(listed.events.len(), 10);
    assert_eq!(listed.events[9].event_id, "zc-new");
    assert_eq!(listed.events[9].origin, Some(berry_protocol::Origin::Live));

    // Truncated fork folds its projection from the logical prefix.
    let truncated = store
        .fork_session_with_limit("zc-src", Some("zc-fork-cut".into()), Some(5), None, Some(5))
        .await
        .expect("truncated fork");
    assert_eq!(truncated.last_seq, 5);
    assert_eq!(store.count_events("zc-fork-cut").await.unwrap(), 0);
    let cut_state = store
        .get_session_state("zc-fork-cut")
        .await
        .unwrap()
        .unwrap();
    let cut_rebuilt = store.rebuild_session_state("zc-fork-cut").await.unwrap();
    assert_eq!(
        serde_json::to_value(&cut_state).unwrap(),
        serde_json::to_value(&cut_rebuilt).unwrap()
    );
    assert_eq!(
        cut_state.files.len(),
        0,
        "e-file at seq 9 is beyond the cut"
    );
    assert!(cut_state.goal.is_some());
    assert_eq!(cut_state.tools.len(), 1);
    assert_eq!(
        store
            .list_events("zc-fork-cut", None, 20)
            .await
            .unwrap()
            .events
            .len(),
        5
    );

    db.cleanup().await;
}

#[tokio::test]
async fn zero_copy_rewind_serves_all_event_read_paths_and_rekeys_ids() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "zcr").await;
    store
        .set_session_modes("zcr", Some("plan"), Some("default"))
        .await
        .unwrap();
    append_all(
        store,
        "zcr",
        vec![
            turn_started("zcr", "e-ts", T + 1000),
            goal_event("zcr", "e-goal", T + 1100),
            tool_started("zcr", "e-tool-start", T + 1200, "a", "ls"),
            tool_completed("zcr", "e-tool-done", T + 1300, "a", "/"),
            thinking_delta("zcr", "e-th-delta", T + 1400, "th1", "think"),
            thinking_settled("zcr", "e-th-set", T + 1500, "th1", "think"),
            message_delta("zcr", "e-msg-delta", T + 1600, "s1", "part"),
            message_settled("zcr", "e-msg-set", T + 1700, "answer"),
            artifact_file("zcr", "e-file", T + 1800),
        ],
    )
    .await;
    let physical_before = store.count_events("zcr").await.unwrap();
    assert_eq!(physical_before, 9);

    let rewound = store.rewind_session("zcr", 7).await.expect("rewind");
    assert_eq!(rewound.epoch, 1);
    assert_eq!(rewound.last_seq, 7);
    assert_eq!(rewound.last_event_at, Some(T + 1600));
    // No event rows copied into the new epoch.
    assert_eq!(store.count_events("zcr").await.unwrap(), physical_before);
    let epoch1_rows: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM session_events WHERE session_id = 'zcr' AND epoch = 1",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(epoch1_rows, 0);
    let cuts = store.list_epoch_cuts("zcr").await.unwrap();
    assert_eq!(cuts.len(), 1);
    assert_eq!(cuts[0].epoch, 1);
    assert_eq!(cuts[0].parent_epoch, 0);
    assert_eq!(cuts[0].cutoff_seq, 7);
    assert_eq!(cuts[0].operation, "rewind");

    let page = store.list_events("zcr", None, 20).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 7);
    let ids: Vec<String> = page.events.iter().map(|e| e.event_id.clone()).collect();
    assert_eq!(
        ids,
        vec![
            "e-ts:r1",
            "e-goal:r1",
            "e-tool-start:r1",
            "e-tool-done:r1",
            "e-th-delta:r1",
            "e-th-set:r1",
            "e-msg-delta:r1",
        ]
    );
    assert!(page.events.iter().all(|e| e.epoch == Some(1)));
    assert!(
        page.events
            .iter()
            .all(|e| e.origin == Some(berry_protocol::Origin::Replay))
    );
    let paged = store
        .list_events("zcr", Some(EventCursor::new(1, 2)), 3)
        .await
        .unwrap();
    assert_eq!(
        paged
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![3, 4, 5]
    );
    let stale = store
        .list_events("zcr", Some(EventCursor::new(0, 7)), 10)
        .await
        .unwrap();
    assert_eq!(stale.kind, EventBatchKind::SnapshotRequired);
    assert_eq!(stale.reason.as_deref(), Some("epoch_changed"));

    let recent = store.list_recent_events("zcr", 2).await.unwrap();
    assert_eq!(
        recent.iter().map(|e| e.seq.unwrap()).collect::<Vec<_>>(),
        vec![6, 7]
    );
    assert_eq!(recent[1].event_id, "e-msg-delta:r1");

    let active = store.active_streams("zcr", 1).await.unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0].stream_id, "s1");
    assert_eq!(active[0].text, "part");
    assert_eq!(active[0].seq, 7);

    assert_eq!(
        store
            .list_tool_boundary_seqs("zcr", 1, None, None, false, 10)
            .await
            .unwrap(),
        vec![3, 4]
    );
    let lookback = store
        .list_tool_call_events_before_many("zcr", 1, &[("a".to_string(), 7)], 10)
        .await
        .unwrap();
    assert_eq!(
        lookback
            .get("a")
            .unwrap()
            .iter()
            .map(|r| r.seq)
            .collect::<Vec<_>>(),
        vec![3, 4]
    );
    assert_eq!(
        store
            .thinking_stream_started_at("zcr", 1, "th1", 6)
            .await
            .unwrap(),
        Some(T + 1400)
    );
    let latest = store
        .latest_reasoning_settled_seqs("zcr", 1, &["th1".to_string()])
        .await
        .unwrap();
    assert_eq!(latest.get("th1"), Some(&6));
    let unread = store
        .count_content_events_after_batch(&[("zcr".to_string(), 1, 0)])
        .await
        .unwrap();
    let single = store.count_content_events_after("zcr", 1, 0).await.unwrap();
    assert_eq!(unread.get("zcr"), Some(&single));
    assert!(single > 0);
    let positions = store.visible_event_positions("zcr", 1).await.unwrap();
    assert!(!positions.is_empty());
    assert!(positions.iter().all(|(_, seq)| *seq <= 7));

    // Snapshot + projection match a fresh rebuild of the logical new epoch.
    let snap = store
        .read_consistent_snapshot("zcr", false, 50)
        .await
        .unwrap()
        .expect("snapshot");
    assert_eq!(snap.recent_events.len(), 7);
    assert_eq!(snap.recent_events[0].event_id, "e-ts:r1");
    assert_eq!(snap.cursor, EventCursor::new(1, 7));
    assert_eq!(snap.active_streams.len(), 1);
    assert_eq!(
        snap.state.goal.as_ref().map(|g| g.objective.as_str()),
        Some("zero-copy goal")
    );
    assert_eq!(snap.state.tools.len(), 1);
    assert_eq!(snap.state.files.len(), 0, "e-file was past the rewind cut");
    assert!(store.get_session_checkpoint("zcr").await.unwrap().is_none());
    let state = store.get_session_state("zcr").await.unwrap().unwrap();
    let rebuilt = store.rebuild_session_state("zcr").await.unwrap();
    assert_eq!(
        serde_json::to_value(&state).unwrap(),
        serde_json::to_value(&rebuilt).unwrap()
    );
    assert_eq!(
        store.event_timestamp_upto("zcr", 0, 7).await.unwrap(),
        Some(T + 1600)
    );

    // Rewind idempotency: replaying the re-keyed logical id deduplicates.
    let dup = store
        .append_event("zcr", goal_event("zcr", "e-goal:r1", T + 1100))
        .await
        .unwrap();
    assert!(dup.deduplicated);
    assert_eq!(dup.event.seq, Some(2));
    assert_eq!(dup.event.epoch, Some(1));
    assert_eq!(epoch1_rows, 0);

    // A live append lands after the inherited prefix.
    let fresh = store
        .append_event(
            "zcr",
            message_delta("zcr", "zcr-new", T + 5000, "s1", "new"),
        )
        .await
        .unwrap();
    assert_eq!(fresh.event.epoch, Some(1));
    assert_eq!(fresh.event.seq, Some(8));
    let listed = store.list_events("zcr", None, 20).await.unwrap();
    assert_eq!(listed.events.len(), 8);
    assert_eq!(listed.events[7].event_id, "zcr-new");
    assert_eq!(listed.events[7].origin, Some(berry_protocol::Origin::Live));

    // Second rewind composes rewind re-keying along the lineage chain.
    let again = store.rewind_session("zcr", 3).await.unwrap();
    assert_eq!(again.epoch, 2);
    assert_eq!(again.last_seq, 3);
    let two = store.list_events("zcr", None, 20).await.unwrap();
    assert_eq!(two.events.len(), 3);
    assert_eq!(two.events[0].event_id, "e-ts:r1:r2");
    assert!(two.events.iter().all(|e| e.epoch == Some(2)));

    db.cleanup().await;
}

#[tokio::test]
async fn fork_at_message_uses_lineage_turn_reads() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "zcm").await;
    append_all(
        store,
        "zcm",
        vec![
            event(
                "zcm",
                "e-queued",
                T + 900,
                BerryEventPayload::PromptQueued {
                    client_message_id: Some("l1".into()),
                    local_id: Some("l1".into()),
                    text: Some("question".into()),
                },
            ),
            turn_started("zcm", "e-ts", T + 2000),
            message_delta("zcm", "e-delta", T + 2100, "s1", "hi"),
        ],
    )
    .await;
    add_message(
        store,
        "m1",
        "zcm",
        1,
        Some("l1"),
        "user",
        json!({"type": "text", "text": "question"}),
        T + 1000,
    )
    .await;
    assert!(
        store
            .mark_message_invoked("zcm", "m1", T + 2000)
            .await
            .unwrap()
    );
    // Rewind zero-copy to seq 2, then resolve the message cut on the lineage epoch.
    store.rewind_session("zcm", 2).await.unwrap();
    let cut: MessageCut = store.cut_before_message("zcm", "m1").await.unwrap();
    assert_eq!(cut.from_seq, 1);
    let prompt = cut.prompt.expect("prompt cut");
    assert_eq!(
        store
            .prompt_turn_first_seq("zcm", 1, &prompt)
            .await
            .unwrap(),
        2
    );
    let forked = store
        .fork_session_at_message("zcm", Some("zcm-fork".into()), 1, cut.from_seq, None, None)
        .await
        .unwrap();
    assert_eq!(forked.last_seq, 1);
    assert_eq!(store.count_events("zcm-fork").await.unwrap(), 0);
    let events = store.list_events("zcm-fork", None, 10).await.unwrap();
    assert_eq!(events.events.len(), 1);
    assert_eq!(events.events[0].payload.type_name(), "prompt.queued");
    assert!(
        store
            .list_messages("zcm-fork", 10, None)
            .await
            .unwrap()
            .is_empty()
    );
    db.cleanup().await;
}

#[tokio::test]
async fn epoch_cuts_gc_protects_referenced_prefixes_and_prunes_the_rest() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "gcs").await;
    // Old timestamps for retention pruning.
    append_all(
        store,
        "gcs",
        vec![
            message_delta("gcs", "old-1", 1_000, "s1", "a"),
            message_delta("gcs", "old-2", 2_000, "s1", "b"),
            message_delta("gcs", "old-3", 3_000, "s1", "c"),
        ],
    )
    .await;
    store
        .fork_session("gcs", Some("gcc".into()), Some(2), None)
        .await
        .unwrap();
    // Source rewinds to 0: old epoch 0 is now superseded, but child cut
    // references seq <= 2.
    store.rewind_session("gcs", 0).await.unwrap();
    let report = store.prune_old_data(5_000).await.expect("prune");
    assert_eq!(
        report.events, 1,
        "only seq 3 past the child's cutoff is pruned"
    );
    let child_events = store.list_events("gcc", None, 10).await.unwrap();
    assert_eq!(
        child_events
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    let src_old = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM session_events WHERE session_id = 'gcs' AND epoch = 0",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(src_old, 2, "referenced prefix stays while child lives");

    // Deleting the source leaves the child's inherited history readable.
    store.delete_session_cascade("gcs").await.unwrap();
    assert!(store.get_session("gcs").await.unwrap().is_none());
    let after_delete = store.list_events("gcc", None, 10).await.unwrap();
    assert_eq!(after_delete.events.len(), 2);
    assert!(after_delete.events.iter().all(|e| e.session_id == "gcc"));

    // Deleting the child garbage-collects the orphaned source ancestor.
    store.delete_session_cascade("gcc").await.unwrap();
    let orphan = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM session_events WHERE session_id = 'gcs'",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(orphan, 0);

    // A second pair: deleting a child of a still-alive parent does not touch
    // live rows; the next prune removes the now-unreferenced old epoch.
    create(store, "gcs2").await;
    append_all(
        store,
        "gcs2",
        vec![
            message_delta("gcs2", "p-old-1", 1_000, "s1", "a"),
            message_delta("gcs2", "p-old-2", 2_000, "s1", "b"),
        ],
    )
    .await;
    store
        .fork_session("gcs2", Some("gcc2".into()), None, None)
        .await
        .unwrap();
    store.rewind_session("gcs2", 0).await.unwrap();
    store.delete_session_cascade("gcc2").await.unwrap();
    let pruned = store.prune_old_data(5_000).await.unwrap();
    assert_eq!(pruned.events, 2);
    let left = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM session_events WHERE session_id = 'gcs2' AND epoch = 0",
    )
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(left, 0);

    db.cleanup().await;
}

#[tokio::test]
async fn legacy_physically_copied_epoch_stays_readable_and_rewindable() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "leg-src").await;
    append_all(
        store,
        "leg-src",
        vec![
            message_delta("leg-src", "leg-e1", T + 1000, "s1", "a"),
            message_delta("leg-src", "leg-e2", T + 2000, "s1", "b"),
        ],
    )
    .await;
    // Simulate an old hub's physical fork: child epoch 0 physically holds the
    // copied rows AND has the epoch_cut pointer.
    create(store, "leg-child").await;
    sqlx::query(
        "INSERT INTO session_events \
         (session_id, epoch, seq, event_id, schema_version, event_type, turn_id, channel, origin, source_seq, `timestamp`, ingested_at, source_json, parent_event_id, correlation_id, payload) \
         SELECT 'leg-child', 0, seq, event_id, schema_version, event_type, turn_id, channel, 'replay', source_seq, `timestamp`, ingested_at, source_json, parent_event_id, correlation_id, payload \
         FROM session_events WHERE session_id = 'leg-src' AND epoch = 0 ORDER BY seq",
    )
    .execute(store.pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO session_event_heads (session_id, epoch, last_seq) VALUES ('leg-child', 0, 2)",
    )
    .execute(store.pool())
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET last_seq = 2 WHERE id = 'leg-child'")
        .execute(store.pool())
        .await
        .unwrap();
    store
        .record_epoch_cut(&berry_store::EpochCutRow {
            session_id: "leg-child".into(),
            epoch: 0,
            parent_session_id: "leg-src".into(),
            parent_epoch: 0,
            cutoff_seq: 2,
            operation: "fork".into(),
            created_at: T,
        })
        .await
        .unwrap();

    // Old data reads physical rows once (no duplicate lineage stitching).
    let page = store.list_events("leg-child", None, 10).await.unwrap();
    assert_eq!(
        page.events
            .iter()
            .map(|e| (e.event_id.as_str(), e.epoch))
            .collect::<Vec<_>>(),
        vec![("leg-e1", Some(0)), ("leg-e2", Some(0))]
    );
    assert_eq!(
        store
            .list_events_with_lineage("leg-child", 10)
            .await
            .unwrap()
            .len(),
        2
    );
    // New zero-copy rewind of a legacy epoch composes with its stored rows.
    store.rewind_session("leg-child", 1).await.unwrap();
    let rewound = store.list_events("leg-child", None, 10).await.unwrap();
    assert_eq!(rewound.events.len(), 1);
    assert_eq!(rewound.events[0].event_id, "leg-e1:r1");
    assert_eq!(rewound.events[0].epoch, Some(1));
    assert_eq!(store.count_events("leg-child").await.unwrap(), 2);

    db.cleanup().await;
}

#[tokio::test]
async fn zero_copy_handles_many_events_without_copying_rows() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "big-src").await;
    const N: i64 = 5_000;
    let payload = serde_json::to_string(&BerryEventPayload::MessageDelta {
        stream: StreamRef::text("s1"),
        offset: 0,
        delta: "x".into(),
        revision: None,
    })
    .unwrap();
    let source_json = serde_json::to_string(&EventSource::default()).unwrap();
    for chunk_start in (1..=N).step_by(200) {
        let chunk_end = (chunk_start + 199).min(N);
        let mut qb = QueryBuilder::<sqlx::MySql>::new(
            "INSERT INTO session_events \
             (session_id, epoch, seq, event_id, schema_version, event_type, turn_id, channel, origin, source_seq, `timestamp`, ingested_at, source_json, parent_event_id, correlation_id, payload) ",
        );
        qb.push_values(chunk_start..=chunk_end, |mut b, seq| {
            b.push_bind("big-src")
                .push_bind(0_i64)
                .push_bind(seq)
                .push_bind(format!("big-{seq}"))
                .push_bind(1_u16)
                .push_bind("message.delta")
                .push_bind(Some("turn-1"))
                .push_bind("transcript")
                .push_bind("live")
                .push_bind(Some(seq))
                .push_bind(T + seq)
                .push_bind(T + seq)
                .push_bind(&source_json)
                .push_bind(Option::<String>::None)
                .push_bind(Option::<String>::None)
                .push_bind(&payload);
        });
        qb.build().execute(store.pool()).await.unwrap();
    }
    sqlx::query("UPDATE sessions SET last_seq = ?, last_event_at = ? WHERE id = 'big-src'")
        .bind(N)
        .bind(T + N)
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO session_event_heads (session_id, epoch, last_seq) VALUES ('big-src', 0, ?)",
    )
    .bind(N)
    .execute(store.pool())
    .await
    .unwrap();
    assert_eq!(store.count_events("big-src").await.unwrap(), N);

    let fork = store
        .fork_session("big-src", Some("big-fork".into()), None, None)
        .await
        .expect("big fork");
    assert_eq!(fork.last_seq, N);
    assert_eq!(store.count_events("big-fork").await.unwrap(), 0);
    let page = store.list_events("big-fork", None, 5).await.unwrap();
    assert_eq!(page.events.len(), 5);
    assert_eq!(page.events[0].seq, Some(1));
    assert!(page.has_more);
    let recent = store.list_recent_events("big-fork", 3).await.unwrap();
    assert_eq!(
        recent.iter().map(|e| e.seq.unwrap()).collect::<Vec<_>>(),
        vec![N - 2, N - 1, N]
    );

    // Rewind to the middle writes no event rows either.
    let rewound = store.rewind_session("big-src", N / 2).await.unwrap();
    assert_eq!(rewound.epoch, 1);
    assert_eq!(rewound.last_seq, N / 2);
    assert_eq!(store.count_events("big-src").await.unwrap(), N);
    let kept = store.list_events("big-src", None, 5).await.unwrap();
    assert_eq!(kept.events.len(), 5);
    assert_eq!(kept.events[0].event_id, "big-1:r1");
    let all_kept = store
        .list_events_with_lineage("big-src", 50_000)
        .await
        .unwrap();
    assert_eq!(all_kept.len() as i64, N / 2);
    assert_eq!(all_kept.last().unwrap().seq, Some(N / 2));
    let state = store.get_session_state("big-src").await.unwrap().unwrap();
    assert!(state.goal.is_none());
    assert!(state.tools.is_empty());

    // A live append continues at N/2 + 1 in epoch 1.
    let fresh = store
        .append_event(
            "big-src",
            message_delta("big-src", "big-new", T + N + 1, "s1", "n"),
        )
        .await
        .unwrap();
    assert_eq!(fresh.event.epoch, Some(1));
    assert_eq!(fresh.event.seq, Some(N / 2 + 1));
    assert_eq!(store.count_events("big-src").await.unwrap(), N + 1);

    db.cleanup().await;
}

#[tokio::test]
async fn concurrent_fork_and_rewind_keep_epoch_seq_consistency() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "race").await;
    append_all(
        store,
        "race",
        (1..=20)
            .map(|i| message_delta("race", &format!("race-e{i}"), T + i * 1000, "s1", "x"))
            .collect(),
    )
    .await;

    let mut forks = Vec::new();
    for n in 0..4 {
        let store = store.clone();
        forks.push(tokio::spawn(async move {
            store
                .fork_session("race", Some(format!("race-f{n}")), None, None)
                .await
                .expect("concurrent fork")
        }));
    }
    let append_store = store.clone();
    let append_task = tokio::spawn(async move {
        append_store
            .append_event(
                "race",
                message_delta("race", "race-live", T + 90_000, "s1", "live"),
            )
            .await
            .expect("concurrent append")
    });
    for (n, handle) in forks.into_iter().enumerate() {
        let fork = handle.await.unwrap();
        let events = store.list_events(&fork.id, None, 100).await.unwrap();
        assert_eq!(events.events.len() as i64, fork.last_seq);
        assert_eq!(
            events
                .events
                .iter()
                .map(|e| e.seq.unwrap())
                .collect::<Vec<_>>(),
            (1..=fork.last_seq).collect::<Vec<_>>()
        );
        assert!(events.events.iter().all(|e| e.epoch == Some(0)));
        assert_eq!(
            store.count_events(&fork.id).await.unwrap(),
            0,
            "fork {n} must not copy events"
        );
    }
    let live = append_task.await.unwrap();
    assert_eq!(live.event.seq, Some(21));

    // Concurrent rewind + append: either order leaves a dense, consistent
    // logical current epoch.
    let before = store.get_session("race").await.unwrap().unwrap();
    assert_eq!(before.last_seq, 21);
    let rewind_store = store.clone();
    let rewind_task = tokio::spawn(async move { rewind_store.rewind_session("race", 10).await });
    let append_store = store.clone();
    let append_task = tokio::spawn(async move {
        append_store
            .append_event(
                "race",
                message_delta("race", "race-after-rw", T + 91_000, "s1", "after"),
            )
            .await
    });
    let rewound = rewind_task.await.unwrap().expect("rewind");
    let _ = append_task.await.unwrap();
    assert_eq!(rewound.epoch, 1);
    let final_row = store.get_session("race").await.unwrap().unwrap();
    let events = store.list_events("race", None, 100).await.unwrap();
    assert_eq!(events.events.len() as i64, final_row.last_seq);
    assert_eq!(
        events
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        (1..=final_row.last_seq).collect::<Vec<_>>()
    );
    assert!(
        events
            .events
            .iter()
            .all(|e| e.epoch == Some(final_row.epoch))
    );
    assert_eq!(final_row.epoch, 1);
    assert!(matches!(
        store.rewind_session("race", 999).await.unwrap_err(),
        StoreError::InvalidEvent(_)
    ));

    db.cleanup().await;
}
