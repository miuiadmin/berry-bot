//! berry-store fork / rewind integration tests (MySQL). Skipped when
//! BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, EventBatchKind, EventCursor, EventSource, Origin,
    SourceKind, StreamRef,
};
use berry_store::{NewMessage, NewSession, StoreError};
use common::TempDb;
use serde_json::{Value, json};

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";
const T: i64 = 1_700_000_000_000;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn turn_started(event_id: &str, at: i64) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        "ignored-by-store",
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: Some("glm-5.4".into()),
            attempt: Some(1),
        },
    );
    ev.timestamp = at;
    ev.turn_id = Some("turn-1".into());
    ev.source_seq = Some(1);
    ev.source = EventSource {
        kind: SourceKind::Agent,
        agent: Some("mock".into()),
        native_session_id: Some("native-sess".into()),
        ..Default::default()
    };
    ev
}

fn message_delta(event_id: &str, delta: &str, at: i64) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        "ignored-by-store",
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: delta.to_string(),
            revision: None,
        },
    );
    ev.timestamp = at;
    ev.turn_id = Some("turn-1".into());
    ev.source_seq = Some(2);
    ev.parent_event_id = Some("parent-1".into());
    ev.correlation_id = Some("corr-1".into());
    ev.source = EventSource {
        kind: SourceKind::Agent,
        agent: Some("mock".into()),
        ..Default::default()
    };
    ev
}

fn message_settled(event_id: &str, text: &str, at: i64) -> BerryEvent {
    let mut ev = BerryEvent::new(
        event_id,
        "ignored-by-store",
        Channel::Transcript,
        BerryEventPayload::MessageSettled {
            stream: StreamRef::text("s1"),
            item_id: Some("item-1".into()),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        },
    );
    ev.timestamp = at;
    ev.turn_id = Some("turn-1".into());
    ev.source_seq = Some(3);
    ev
}

async fn create_source(store: &berry_store::Store, id: &str, tag: &str) -> berry_store::SessionRow {
    store
        .create_session(NewSession {
            id: Some(id.to_string()),
            namespace: Some("ns-a".into()),
            machine_id: Some("m-1".into()),
            tag: Some(tag.to_string()),
            agent: Some("claude".into()),
            model: Some("glm-5.4".into()),
            cwd: Some("/work".into()),
            metadata: Some(json!({"k": "v"})),
        })
        .await
        .expect("create session")
}

#[allow(clippy::too_many_arguments)]
async fn add_message(
    store: &berry_store::Store,
    id: &str,
    session_id: &str,
    seq: i64,
    local_id: Option<&str>,
    role: &str,
    content: Value,
    created_at: i64,
) {
    store
        .insert_message(NewMessage {
            id: id.to_string(),
            session_id: session_id.to_string(),
            seq,
            local_id: local_id.map(str::to_string),
            role: Some(role.to_string()),
            content,
            created_at,
        })
        .await
        .expect("insert message");
}

#[tokio::test]
async fn fork_copies_fields_events_messages_and_search() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create_source(store, "src", "source-tag").await;
    store.set_session_title("src", "源会话标题").await.unwrap();

    // 3 source events at known timestamps (the fork boundary is T+3000).
    let e1 = turn_started("evt-1", T + 1000);
    let e2 = message_delta("evt-2", "hello", T + 2000);
    let e3 = message_settled("evt-3", "final answer", T + 3000);
    for (event, expect_seq) in [(e1.clone(), 1), (e2.clone(), 2), (e3.clone(), 3)] {
        let out = store.append_event("src", event).await.unwrap();
        assert_eq!(out.event.seq, Some(expect_seq));
        assert_eq!(out.event.epoch, Some(0));
    }

    // Projected messages: m1/m2/m4 at or before the cutoff (inclusive),
    // m3 after it must not be copied.
    add_message(
        store,
        "m1",
        "src",
        11,
        Some("local-1"),
        "user",
        json!({"type": "text", "text": "今天下午去北京路吃火锅"}),
        T + 1200,
    )
    .await;
    add_message(
        store,
        "m2",
        "src",
        12,
        Some("local-2"),
        "assistant",
        json!([
            {"type": "text", "text": "第二条 hello fork"},
            {"type": "tool_use", "name": "Bash", "input": {"command": "ls"}}
        ]),
        T + 2200,
    )
    .await;
    add_message(
        store,
        "m3",
        "src",
        13,
        Some("local-3"),
        "user",
        json!({"type": "text", "text": "after cutoff 不应复制"}),
        T + 3500,
    )
    .await;
    add_message(
        store,
        "m4",
        "src",
        14,
        Some("local-4"),
        "assistant",
        json!({"type": "text", "text": "边界时刻的消息"}),
        T + 3000,
    )
    .await;
    // Delivery state + invoked_at survive the copy.
    assert!(
        store
            .set_message_delivery_state("src", "m1", "dispatched")
            .await
            .unwrap()
    );
    sqlx::query("UPDATE messages SET invoked_at = ? WHERE id = ?")
        .bind(T + 2300)
        .bind("m2")
        .execute(store.pool())
        .await
        .unwrap();

    let before = now_ms();
    let fork = store
        .fork_session("src", Some("fork-1".into()), None, Some("fork-tag"))
        .await
        .expect("fork full");
    assert_eq!(fork.id, "fork-1");
    assert_eq!(fork.namespace, "ns-a");
    assert_eq!(fork.machine_id.as_deref(), Some("m-1"));
    assert_eq!(fork.tag.as_deref(), Some("fork-tag"));
    assert_eq!(fork.agent.as_deref(), Some("claude"));
    assert_eq!(fork.model.as_deref(), Some("glm-5.4"));
    assert_eq!(fork.cwd.as_deref(), Some("/work"));
    assert_eq!(fork.status, "active");
    assert_eq!(fork.title.as_deref(), Some("源会话标题"));
    assert_eq!(fork.epoch, 0);
    assert_eq!(fork.last_seq, 3);
    assert_eq!(fork.last_event_at, Some(T + 3000));
    assert!(fork.created_at >= before && fork.updated_at >= before);
    let metadata = fork.metadata.as_ref().expect("fork metadata");
    assert_eq!(metadata["k"], "v");
    assert_eq!(metadata["forkedFrom"], "src");
    assert_eq!(metadata["forkedAtSeq"], 3);

    // Persisted row matches.
    let stored = store.get_session("fork-1").await.unwrap().unwrap();
    assert_eq!(stored.epoch, 0);
    assert_eq!(stored.last_seq, 3);
    assert_eq!(stored.title.as_deref(), Some("源会话标题"));
    assert_eq!(stored.metadata.unwrap()["forkedFrom"], "src");

    // Copied events keep their seq/ids/payload/timestamp but are `replay`
    // rows under epoch 0 with a fresh ingested_at.
    let page = store.list_events("fork-1", None, 10).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 3);
    assert_eq!(
        page.events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2, 3]
    );
    for (event, source_event) in page.events.iter().zip([&e1, &e2, &e3]) {
        assert_eq!(event.event_id, source_event.event_id);
        assert_eq!(event.epoch, Some(0));
        assert_eq!(event.origin, Some(Origin::Replay));
        assert_eq!(event.session_id, "fork-1");
        assert_eq!(event.turn_id, source_event.turn_id);
        assert_eq!(event.timestamp, source_event.timestamp);
        assert_eq!(event.source_seq, source_event.source_seq);
        assert_eq!(
            serde_json::to_value(&event.source).unwrap(),
            serde_json::to_value(&source_event.source).unwrap()
        );
        assert_eq!(event.parent_event_id, source_event.parent_event_id);
        assert_eq!(event.correlation_id, source_event.correlation_id);
        assert_eq!(event.channel, source_event.channel);
        assert_eq!(
            serde_json::to_value(&event.payload).unwrap(),
            serde_json::to_value(&source_event.payload).unwrap()
        );
        assert!(event.ingested_at.is_some());
    }
    // The source remains untouched (`live` origin, 3 events).
    let source_page = store.list_events("src", None, 10).await.unwrap();
    assert_eq!(source_page.events.len(), 3);
    assert!(
        source_page
            .events
            .iter()
            .all(|e| e.origin == Some(Origin::Live))
    );

    // Copied messages: m1, m2 and m4 (created_at == cutoff included); m3
    // excluded. New ids (not the source ids) and preserved fields.
    let messages = store.list_messages("fork-1", 50, None).await.unwrap();
    assert_eq!(
        messages.iter().map(|m| m.seq).collect::<Vec<_>>(),
        vec![11, 12, 14]
    );
    assert_eq!(messages.len(), 3);
    for (msg, (src_id, src_local)) in
        messages
            .iter()
            .zip([("m1", "local-1"), ("m2", "local-2"), ("m4", "local-4")])
    {
        assert_ne!(msg.id, src_id, "forked message id must be fresh");
        assert!(msg.id.starts_with(src_id), "forked id: {}", msg.id);
        assert!(msg.id.chars().count() <= 64, "id too long: {}", msg.id);
        assert_eq!(msg.session_id, "fork-1");
        assert_eq!(msg.local_id.as_deref(), Some(src_local));
    }
    assert_eq!(messages[0].role.as_deref(), Some("user"));
    assert_eq!(messages[0].delivery_state, "dispatched");
    assert_eq!(messages[0].created_at, T + 1200);
    assert_eq!(messages[0].content["text"], "今天下午去北京路吃火锅");
    assert_eq!(messages[1].delivery_state, "queued");
    assert_eq!(messages[1].invoked_at, Some(T + 2300));
    assert_eq!(messages[1].content[0]["text"], "第二条 hello fork");
    assert_eq!(messages[2].created_at, T + 3000);

    // Full-text search reaches forked history with the new message id, and
    // the source's own index row still maps to the source message.
    let hits = store
        .search_messages("北京路", Some("fork-1"), None, 10)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, "fork-1");
    assert_eq!(hits[0].message_id, messages[0].id);
    assert!(hits[0].snippet.contains("北京路"));
    let hello_hits = store
        .search_messages("hello", Some("fork-1"), None, 10)
        .await
        .unwrap();
    assert_eq!(hello_hits.len(), 1);
    assert_eq!(hello_hits[0].message_id, messages[1].id);
    let excluded = store
        .search_messages("不应复制", Some("fork-1"), None, 10)
        .await
        .unwrap();
    assert!(excluded.is_empty(), "m3 must not be copied: {excluded:?}");

    let source_hits = store
        .search_messages("北京路", Some("src"), None, 10)
        .await
        .unwrap();
    assert_eq!(source_hits.len(), 1);
    assert_eq!(source_hits[0].message_id, "m1");

    // Appending to the fork starts after its copied seq (4) and leaves the
    // source untouched.
    let out = store
        .append_event("fork-1", message_delta("fork-evt-1", "new", T + 5000))
        .await
        .unwrap();
    assert_eq!(out.event.epoch, Some(0));
    assert_eq!(out.event.seq, Some(4));
    // Zero-copy lineage: only the fork's own live event is physical; its
    // three historical events live in the source epoch.
    assert_eq!(store.count_events("fork-1").await.unwrap(), 1);
    assert_eq!(
        store
            .list_events("fork-1", None, 10)
            .await
            .unwrap()
            .events
            .len(),
        4
    );
    assert_eq!(store.count_events("src").await.unwrap(), 3);

    db.cleanup().await;
}

#[tokio::test]
async fn fork_truncated_zero_auto_id_and_errors() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create_source(store, "src-t", "src-tag").await;
    for i in 1..=4 {
        let event = message_delta(&format!("evt-{i}"), &format!("d{i}"), T + i * 1000);
        let out = store.append_event("src-t", event).await.unwrap();
        assert_eq!(out.event.seq, Some(i));
    }
    add_message(
        store,
        "tm1",
        "src-t",
        1,
        Some("tl-1"),
        "user",
        json!({"type": "text", "text": "第一条消息"}),
        T + 1500,
    )
    .await;
    add_message(
        store,
        "tm2",
        "src-t",
        2,
        None,
        "assistant",
        json!({"type": "text", "text": "第二条火龙果"}),
        T + 2500,
    )
    .await;
    add_message(
        store,
        "tm3",
        "src-t",
        3,
        None,
        "user",
        json!({"type": "text", "text": "第三条消息"}),
        T + 4500,
    )
    .await;

    // Truncated fork at seq 2: only events 1..=2 and messages <= T+2000.
    let f2 = store
        .fork_session("src-t", Some("fork-u2".into()), Some(2), None)
        .await
        .expect("fork at seq 2");
    assert_eq!(f2.last_seq, 2);
    assert_eq!(f2.last_event_at, Some(T + 2000));
    assert_eq!(f2.tag.as_deref(), Some("src-tag"));
    assert_eq!(f2.metadata.as_ref().unwrap()["forkedAtSeq"], 2);
    let page = store.list_events("fork-u2", None, 10).await.unwrap();
    assert_eq!(
        page.events
            .iter()
            .map(|e| (e.event_id.as_str(), e.seq.unwrap()))
            .collect::<Vec<_>>(),
        vec![("evt-1", 1), ("evt-2", 2)]
    );
    let msgs = store.list_messages("fork-u2", 10, None).await.unwrap();
    assert_eq!(msgs.len(), 1);
    assert!(
        msgs[0].content["text"]
            .as_str()
            .unwrap()
            .contains("第一条消息")
    );
    let hits = store
        .search_messages("第一条消息", Some("fork-u2"), None, 10)
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, "fork-u2");
    let second_hits = store
        .search_messages("火龙果", Some("fork-u2"), None, 10)
        .await
        .unwrap();
    assert!(second_hits.is_empty());

    // Fork at seq 0: empty event log and message projection, ready to
    // append from seq 1.
    let f0 = store
        .fork_session("src-t", Some("fork-u0".into()), Some(0), None)
        .await
        .expect("fork at seq 0");
    assert_eq!(f0.last_seq, 0);
    assert_eq!(f0.last_event_at, None);
    assert_eq!(f0.metadata.as_ref().unwrap()["forkedAtSeq"], 0);
    assert_eq!(
        store
            .list_events("fork-u0", None, 10)
            .await
            .unwrap()
            .events
            .len(),
        0
    );
    assert!(
        store
            .list_messages("fork-u0", 10, None)
            .await
            .unwrap()
            .is_empty()
    );
    let out = store
        .append_event("fork-u0", message_delta("u0-evt", "fresh", T + 9000))
        .await
        .unwrap();
    assert_eq!(out.event.epoch, Some(0));
    assert_eq!(out.event.seq, Some(1));

    // Boundary equal to last_seq + auto-generated id + metadata merge from an
    // object; metadata non-object gets wrapped as `sourceMetadata`.
    let auto = store
        .fork_session("src-t", None, Some(4), Some("override"))
        .await
        .expect("fork at last seq with generated id");
    assert!(auto.id.starts_with("sess_"), "generated id: {}", auto.id);
    assert_eq!(auto.last_seq, 4);
    assert_eq!(auto.tag.as_deref(), Some("override"));
    assert_eq!(auto.last_event_at, Some(T + 4000));
    assert_eq!(
        store
            .list_events(&auto.id, None, 10)
            .await
            .unwrap()
            .events
            .len(),
        4
    );
    // Messages up to T+4000: tm1 and tm2 (tm3 at T+4500 excluded).
    let auto_msgs = store.list_messages(&auto.id, 10, None).await.unwrap();
    assert_eq!(auto_msgs.len(), 2);
    let auto_hits = store
        .search_messages("火龙果", Some(&auto.id), None, 10)
        .await
        .unwrap();
    assert_eq!(auto_hits.len(), 1);
    assert_eq!(auto_hits[0].session_id, auto.id);

    // Non-object metadata is preserved under `sourceMetadata`.
    store
        .create_session(NewSession {
            id: Some("src-weird".into()),
            tag: Some("weird".into()),
            metadata: Some(json!("legacy-string")),
            ..Default::default()
        })
        .await
        .unwrap();
    let weird = store
        .fork_session("src-weird", Some("fork-weird".into()), None, None)
        .await
        .unwrap();
    let meta = weird.metadata.as_ref().unwrap();
    assert_eq!(meta["sourceMetadata"], "legacy-string");
    assert_eq!(meta["forkedFrom"], "src-weird");
    assert_eq!(meta["forkedAtSeq"], 0);
    assert_eq!(weird.tag.as_deref(), Some("weird"));

    // Missing source.
    let err = store
        .fork_session("nope", Some("fork-nope".into()), None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::SessionNotFound(id) if id == "nope"));
    // Out-of-range boundaries.
    for bad in [5, -1] {
        let err = store
            .fork_session("src-t", Some("fork-bad".into()), Some(bad), None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, StoreError::InvalidEvent(ref msg) if msg.contains("fork boundary out of range")),
            "bad upto {bad}: {err}"
        );
    }
    // Existing destination id (other session or the source itself).
    for conflict in ["fork-u2", "src-t"] {
        let err = store
            .fork_session("src-t", Some(conflict.to_string()), Some(1), None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, StoreError::Conflict(ref msg) if msg.contains("already exists")),
            "conflict {conflict}: {err}"
        );
    }

    db.cleanup().await;
}

#[tokio::test]
async fn rewind_advances_epoch_and_keeps_old_events() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create_source(store, "rw", "rw-tag").await;
    store.set_session_title("rw", "回滚会话").await.unwrap();
    for i in 1..=3 {
        let out = store
            .append_event("rw", message_delta(&format!("rw-e{i}"), "x", T + i * 1000))
            .await
            .unwrap();
        assert_eq!(out.event.epoch, Some(0));
        assert_eq!(out.event.seq, Some(i));
    }

    // Rewind to the tail (valid: to_seq == last_seq): the kept events are
    // replayed into the new epoch, so lastSeq is toSeq.
    let before = now_ms();
    let rewound = store.rewind_session("rw", 3).await.expect("rewind");
    assert_eq!(rewound.epoch, 1);
    assert_eq!(rewound.last_seq, 3);
    assert!(rewound.updated_at >= before);
    assert_eq!(rewound.tag.as_deref(), Some("rw-tag"));
    assert_eq!(rewound.title.as_deref(), Some("回滚会话"));
    assert_eq!(rewound.metadata.as_ref().unwrap()["k"], "v");

    let stored = store.get_session("rw").await.unwrap().unwrap();
    assert_eq!(stored.epoch, 1);
    assert_eq!(stored.last_seq, 3);

    // Old epoch rows stay for audit; the new zero-copy epoch reads the kept
    // three through its epoch_cut without physical copies.
    assert_eq!(store.count_events("rw").await.unwrap(), 3);
    let current = store.list_events("rw", None, 10).await.unwrap();
    assert_eq!(current.kind, EventBatchKind::Events);
    let ids: Vec<&str> = current
        .events
        .iter()
        .map(|event| event.event_id.as_str())
        .collect();
    assert_eq!(ids, ["rw-e1:r1", "rw-e2:r1", "rw-e3:r1"]);
    assert!(
        current
            .events
            .iter()
            .all(|event| event.origin == Some(Origin::Replay))
    );
    // A cursor from the old epoch asks for a snapshot.
    let stale = store
        .list_events("rw", Some(EventCursor::new(0, 3)), 10)
        .await
        .unwrap();
    assert_eq!(stale.kind, EventBatchKind::SnapshotRequired);
    assert_eq!(stale.reason.as_deref(), Some("epoch_changed"));
    // A cursor already on the new epoch reads what it holds.
    let fresh_cursor = store
        .list_events("rw", Some(EventCursor::new(1, 0)), 10)
        .await
        .unwrap();
    assert_eq!(fresh_cursor.kind, EventBatchKind::Events);
    assert_eq!(fresh_cursor.events.len(), 3);
    assert_eq!(fresh_cursor.next_cursor, Some(EventCursor::new(1, 3)));

    // Appending after the rewind goes on in epoch 1, after the replayed ones.
    let out = store
        .append_event("rw", message_delta("rw-new-1", "after rewind", T + 5000))
        .await
        .unwrap();
    assert_eq!(out.event.epoch, Some(1));
    assert_eq!(out.event.seq, Some(4));
    assert!(!out.deduplicated);
    let listed = store.list_events("rw", None, 10).await.unwrap();
    assert_eq!(listed.events.len(), 4);
    let last = &listed.events[3];
    assert_eq!(last.event_id, "rw-new-1");
    assert_eq!(last.epoch, Some(1));
    assert_eq!(last.seq, Some(4));
    assert_eq!(store.count_events("rw").await.unwrap(), 4);

    // Rewind again -> epoch 2 keeps the first event; the epoch-1 cursor is
    // now stale.
    let again = store.rewind_session("rw", 1).await.expect("rewind again");
    assert_eq!(again.epoch, 2);
    assert_eq!(again.last_seq, 1);
    let stale_one = store
        .list_events("rw", Some(EventCursor::new(1, 1)), 10)
        .await
        .unwrap();
    assert_eq!(stale_one.kind, EventBatchKind::SnapshotRequired);
    assert_eq!(stale_one.reason.as_deref(), Some("epoch_changed"));
    let out = store
        .append_event("rw", message_delta("rw-new-2", "epoch two", T + 6000))
        .await
        .unwrap();
    assert_eq!(out.event.epoch, Some(2));
    assert_eq!(out.event.seq, Some(2));
    assert_eq!(store.count_events("rw").await.unwrap(), 5);

    // Out-of-range `to_seq` values are rejected and leave the epoch alone.
    for bad in [3, -1] {
        let err = store.rewind_session("rw", bad).await.unwrap_err();
        assert!(
            matches!(err, StoreError::InvalidEvent(ref msg) if msg.contains("to_seq out of range")),
            "bad to_seq {bad}: {err}"
        );
    }
    assert_eq!(store.get_session("rw").await.unwrap().unwrap().epoch, 2);
    assert_eq!(store.get_session("rw").await.unwrap().unwrap().last_seq, 2);

    // Missing session.
    let err = store.rewind_session("missing-rw", 0).await.unwrap_err();
    assert!(matches!(err, StoreError::SessionNotFound(id) if id == "missing-rw"));

    db.cleanup().await;
}

#[tokio::test]
async fn fork_copies_only_current_epoch_after_source_rewind() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create_source(store, "src-rw", "rw").await;
    for i in 1..=2 {
        store
            .append_event(
                "src-rw",
                message_delta(&format!("old-{i}"), "old", T + i * 1000),
            )
            .await
            .unwrap();
    }
    store.rewind_session("src-rw", 2).await.unwrap();
    let out = store
        .append_event("src-rw", message_delta("new-1", "new", T + 7000))
        .await
        .unwrap();
    // The rewind kept the first two: the new event is the third of epoch 1.
    assert_eq!(out.event.epoch, Some(1));
    assert_eq!(out.event.seq, Some(3));

    // The fork copies only the current epoch (two replayed, one new) as
    // epoch 0, seq 1 to 3.
    let fork = store
        .fork_session("src-rw", Some("fork-rw".into()), None, None)
        .await
        .expect("fork after rewind");
    assert_eq!(fork.last_seq, 3);
    assert_eq!(fork.last_event_at, Some(T + 7000));
    assert_eq!(fork.metadata.as_ref().unwrap()["forkedAtSeq"], 3);
    let page = store.list_events("fork-rw", None, 10).await.unwrap();
    let copied: Vec<&str> = page
        .events
        .iter()
        .map(|event| event.event_id.as_str())
        .collect();
    assert_eq!(copied, ["old-1:r1", "old-2:r1", "new-1"]);
    assert_eq!(page.events[2].epoch, Some(0));
    assert_eq!(page.events[2].seq, Some(3));
    assert_eq!(page.events[2].origin, Some(Origin::Replay));
    // Nothing of the old epoch, which held one event more; the fork itself
    // has zero physical event rows (all three come through its cut).
    assert_eq!(store.count_events("fork-rw").await.unwrap(), 0);

    // A boundary past the current epoch's last seq is refused.
    let err = store
        .fork_session("src-rw", Some("fork-rw-2".into()), Some(4), None)
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::InvalidEvent(_)));

    db.cleanup().await;
}

#[tokio::test]
async fn concurrent_forks_are_independent() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create_source(store, "src-c", "concurrent").await;
    for i in 1..=2 {
        store
            .append_event(
                "src-c",
                message_delta(&format!("c-evt-{i}"), "x", T + i * 1000),
            )
            .await
            .unwrap();
    }
    add_message(
        store,
        "cm1",
        "src-c",
        1,
        Some("cl1"),
        "user",
        json!({"type": "text", "text": "concurrent fork message"}),
        T + 1500,
    )
    .await;

    let mut handles = Vec::new();
    for i in 0..4 {
        let store = store.clone();
        handles.push(tokio::spawn(async move {
            store
                .fork_session("src-c", Some(format!("fork-c{i}")), None, None)
                .await
                .expect("concurrent fork")
        }));
    }
    for (i, handle) in handles.into_iter().enumerate() {
        let fork = handle.await.unwrap();
        assert_eq!(fork.id, format!("fork-c{i}"));
        assert_eq!(fork.last_seq, 2);
        assert_eq!(fork.last_event_at, Some(T + 2000));
        assert_eq!(fork.metadata.as_ref().unwrap()["forkedFrom"], "src-c");
        assert_eq!(
            store
                .list_events(&fork.id, None, 10)
                .await
                .unwrap()
                .events
                .len(),
            2
        );
        assert_eq!(
            store.list_messages(&fork.id, 10, None).await.unwrap().len(),
            1
        );
    }
    // A later append to one fork does not affect the others or the source.
    let out = store
        .append_event("fork-c0", message_delta("fc0-new", "new", T + 9000))
        .await
        .unwrap();
    assert_eq!(out.event.seq, Some(3));
    assert_eq!(store.count_events("fork-c0").await.unwrap(), 1);
    assert_eq!(store.count_events("fork-c1").await.unwrap(), 0);
    assert_eq!(store.count_events("src-c").await.unwrap(), 2);

    db.cleanup().await;
}

#[tokio::test]
async fn fork_with_limit_rejects_oversized_copy_without_writing() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create_source(store, "src-lim", "lim").await;
    for (seq, event_id) in [(1, "e1"), (2, "e2"), (3, "e3")] {
        store
            .append_event("src-lim", message_delta(event_id, "x", T + seq))
            .await
            .expect("append");
    }

    // 3 events > limit 2 -> ForkTooLarge, nothing written.
    let err = store
        .fork_session_with_limit("src-lim", Some("fork-lim".into()), None, None, Some(2))
        .await
        .expect_err("oversized fork must fail");
    assert!(
        matches!(err, StoreError::ForkTooLarge(_)),
        "unexpected error: {err:?}"
    );
    assert!(
        store.get_session("fork-lim").await.unwrap().is_none(),
        "rejected fork must not create a session row"
    );

    // A smaller boundary (uptoSeq = 2 -> 2 events) is allowed under limit 2.
    let forked = store
        .fork_session_with_limit(
            "src-lim",
            Some("fork-lim-ok".into()),
            Some(2),
            None,
            Some(2),
        )
        .await
        .expect("boundary within limit");
    assert_eq!(forked.last_seq, 2);
    assert_eq!(store.count_events("fork-lim-ok").await.unwrap(), 0);
    assert_eq!(
        store
            .list_events("fork-lim-ok", None, 10)
            .await
            .unwrap()
            .events
            .len(),
        2
    );

    // No limit keeps the original behaviour.
    let unlimited = store
        .fork_session_with_limit("src-lim", Some("fork-lim-all".into()), None, None, None)
        .await
        .expect("unlimited fork");
    assert_eq!(unlimited.last_seq, 3);

    db.cleanup().await;
}

#[tokio::test]
async fn rewind_clamps_read_watermark_to_the_new_transcript_epoch() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create_source(store, "rw-read", "rw-read-tag").await;
    for i in 1..=3 {
        store
            .append_event(
                "rw-read",
                message_settled(&format!("rw-read-e{i}"), "x", T + i * 1000),
            )
            .await
            .unwrap();
    }
    store
        .set_read_state("rw-read", "ns-a", "admin", None, 3)
        .await
        .unwrap();
    let rewound = store.rewind_session("rw-read", 2).await.unwrap();
    assert_eq!(rewound.transcript_seq, 2);
    let state = store
        .get_read_state("rw-read", "admin")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        state.last_read_seq, 2,
        "watermark clamped into the new epoch"
    );
    // A content event after the rewind is unread again.
    store
        .append_event("rw-read", message_settled("rw-read-e4", "y", T + 4000))
        .await
        .unwrap();
    let session = store.get_session("rw-read").await.unwrap().unwrap();
    assert!(session.transcript_seq > state.last_read_seq);
}
