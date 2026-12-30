//! berry-store integration tests (MySQL). Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, EventBatchKind, EventCursor, EventSource, SourceKind,
    StreamRef,
};
use berry_store::{NewMachine, NewMessage, NewSession, StoreError};
use common::TempDb;
use serde_json::json;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn delta_event(event_id: &str, delta: &str) -> BerryEvent {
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
    ev.timestamp = 1_700_000_000_000;
    ev.turn_id = Some("turn-1".into());
    ev.source_seq = Some(1);
    ev.source = EventSource {
        kind: SourceKind::Agent,
        agent: Some("mock".into()),
        ..Default::default()
    };
    ev
}

async fn make_session(store: &berry_store::Store, name: &str) -> String {
    let row = store
        .create_session(NewSession {
            tag: Some(name.to_string()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session");
    row.id
}

#[tokio::test]
async fn creates_session_and_appends_events() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "append").await;

    let sess = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(sess.epoch, 0);
    assert_eq!(sess.last_seq, 0);

    for i in 1..=3 {
        let out = store
            .append_event(&sid, delta_event(&format!("e{i}"), &format!("d{i}")))
            .await
            .unwrap();
        assert!(!out.deduplicated);
        assert_eq!(out.event.seq, Some(i));
        assert_eq!(out.event.epoch, Some(0));
        assert_eq!(out.event.session_id, sid);
        assert!(out.event.ingested_at.is_some());
    }
    assert_eq!(store.count_events(&sid).await.unwrap(), 3);

    let sess = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(sess.last_seq, 3);
    assert!(sess.last_event_at.is_some());

    let page = store.list_events(&sid, None, 10).await.unwrap();
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 3);
    assert_eq!(page.events[0].event_type(), "message.delta");
    assert_eq!(page.events[2].seq, Some(3));
    assert_eq!(page.next_cursor, Some(EventCursor::new(0, 3)));
    assert!(!page.has_more);

    db.cleanup().await;
}

#[tokio::test]
async fn append_is_idempotent_on_event_id() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "idem").await;

    let first = store
        .append_event(&sid, delta_event("dup-1", "a"))
        .await
        .unwrap();
    assert!(!first.deduplicated);
    assert_eq!(first.event.seq, Some(1));

    let second = store
        .append_event(&sid, delta_event("dup-1", "a"))
        .await
        .unwrap();
    assert!(second.deduplicated);
    assert_eq!(second.event.seq, Some(1));
    assert_eq!(store.count_events(&sid).await.unwrap(), 1);

    let third = store
        .append_event(&sid, delta_event("dup-2", "b"))
        .await
        .unwrap();
    assert_eq!(third.event.seq, Some(2));

    db.cleanup().await;
}

#[tokio::test]
async fn list_events_reports_snapshot_required_for_stale_cursors() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "cursor").await;
    store
        .append_event(&sid, delta_event("e1", "a"))
        .await
        .unwrap();
    store
        .append_event(&sid, delta_event("e2", "b"))
        .await
        .unwrap();

    // Wrong epoch.
    let stale_epoch = store
        .list_events(&sid, Some(EventCursor::new(7, 0)), 10)
        .await
        .unwrap();
    assert_eq!(stale_epoch.kind, EventBatchKind::SnapshotRequired);
    assert_eq!(stale_epoch.reason.as_deref(), Some("epoch_changed"));
    assert!(stale_epoch.events.is_empty());

    // seq past max.
    let past_end = store
        .list_events(&sid, Some(EventCursor::new(0, 99)), 10)
        .await
        .unwrap();
    assert_eq!(past_end.kind, EventBatchKind::SnapshotRequired);
    assert_eq!(past_end.reason.as_deref(), Some("cursor_out_of_range"));

    // Valid cursor at head: empty page, cursor preserved.
    let at_head = store
        .list_events(&sid, Some(EventCursor::new(0, 2)), 10)
        .await
        .unwrap();
    assert_eq!(at_head.kind, EventBatchKind::Events);
    assert!(at_head.events.is_empty());
    assert!(!at_head.has_more);
    assert_eq!(at_head.next_cursor, Some(EventCursor::new(0, 2)));

    db.cleanup().await;
}

#[tokio::test]
async fn pagination_returns_has_more_and_cursor() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "pages").await;
    for i in 1..=5 {
        store
            .append_event(&sid, delta_event(&format!("e{i}"), "x"))
            .await
            .unwrap();
    }

    let page1 = store.list_events(&sid, None, 2).await.unwrap();
    assert_eq!(
        page1
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![1, 2]
    );
    assert!(page1.has_more);
    assert_eq!(page1.next_cursor, Some(EventCursor::new(0, 2)));

    let page2 = store.list_events(&sid, page1.next_cursor, 2).await.unwrap();
    assert_eq!(
        page2
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![3, 4]
    );
    assert!(page2.has_more);

    let page3 = store.list_events(&sid, page2.next_cursor, 2).await.unwrap();
    assert_eq!(
        page3
            .events
            .iter()
            .map(|e| e.seq.unwrap())
            .collect::<Vec<_>>(),
        vec![5]
    );
    assert!(!page3.has_more);
    assert_eq!(page3.next_cursor, Some(EventCursor::new(0, 5)));
    assert_eq!(page3.to_batch_response().events.len(), 1);

    db.cleanup().await;
}

#[tokio::test]
async fn concurrent_appends_allocate_unique_sequences() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = db.store.clone();
    let sid = make_session(&store, "concurrent").await;

    let mut handles = Vec::new();
    for worker in 0..8 {
        let store = store.clone();
        let sid = sid.clone();
        handles.push(tokio::spawn(async move {
            for n in 0..5 {
                store
                    .append_event(&sid, delta_event(&format!("w{worker}-{n}"), "x"))
                    .await
                    .expect("concurrent append");
            }
        }));
    }
    for h in handles {
        h.await.unwrap();
    }

    assert_eq!(store.count_events(&sid).await.unwrap(), 40);
    let page = store.list_events(&sid, None, 100).await.unwrap();
    let seqs: Vec<i64> = page.events.iter().map(|e| e.seq.unwrap()).collect();
    assert_eq!(seqs, (1..=40).collect::<Vec<_>>());

    db.cleanup().await;
}

#[tokio::test]
async fn batch_append_is_atomic_and_dedupes() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "batch").await;

    let outcomes = store
        .append_events(
            &sid,
            vec![
                delta_event("b1", "1"),
                delta_event("b2", "2"),
                delta_event("b1", "1"),
            ],
        )
        .await
        .unwrap();
    assert_eq!(outcomes.len(), 3);
    assert_eq!(outcomes[0].event.seq, Some(1));
    assert_eq!(outcomes[1].event.seq, Some(2));
    assert!(outcomes[2].deduplicated);
    assert_eq!(outcomes[2].event.seq, Some(1));
    assert_eq!(store.count_events(&sid).await.unwrap(), 2);

    db.cleanup().await;
}

#[tokio::test]
async fn missing_session_is_an_error() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let err = db
        .store
        .append_event("nope", delta_event("e", "x"))
        .await
        .unwrap_err();
    assert!(matches!(err, StoreError::SessionNotFound(id) if id == "nope"));
    let err = db.store.list_events("nope", None, 10).await.unwrap_err();
    assert!(matches!(err, StoreError::SessionNotFound(_)));
    db.cleanup().await;
}

#[tokio::test]
async fn machines_upsert_and_offline() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let m = store
        .upsert_machine(NewMachine {
            id: "machine-1".into(),
            name: Some("mac-mini".into()),
            runner_version: Some("0.1.0".into()),
            capabilities: Some(json!({"agents": ["claude", "acp"]})),
            online: true,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(m.online_state, "online");
    assert!(m.last_seen_at.is_some());
    assert_eq!(m.capabilities.as_ref().unwrap()["agents"][0], "claude");

    store.mark_machine_offline("machine-1").await.unwrap();
    let m2 = store.get_machine("machine-1").await.unwrap().unwrap();
    assert_eq!(m2.online_state, "offline");
    assert_eq!(store.list_machines(None).await.unwrap().len(), 1);

    db.cleanup().await;
}

#[tokio::test]
async fn messages_upsert_and_list_window() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "messages").await;
    for i in 1..=3 {
        store
            .insert_message(NewMessage {
                id: format!("m{i}"),
                session_id: sid.clone(),
                seq: i,
                local_id: Some(format!("local-{i}")),
                role: Some("user".into()),
                content: json!({"type": "text", "text": format!("msg {i}")}),
                created_at: 1_700_000_000_000 + i,
            })
            .await
            .unwrap();
    }
    // Upsert same id with new content.
    store
        .insert_message(NewMessage {
            id: "m3".into(),
            session_id: sid.clone(),
            seq: 3,
            local_id: Some("local-3".into()),
            role: Some("user".into()),
            content: json!({"type": "text", "text": "msg 3 edited"}),
            created_at: 1_700_000_000_003,
        })
        .await
        .unwrap();

    let last_two = store.list_messages(&sid, 2, None).await.unwrap();
    assert_eq!(
        last_two.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["m2", "m3"]
    );
    assert_eq!(last_two[1].content["text"], "msg 3 edited");

    let before3 = store.list_messages(&sid, 10, Some(3)).await.unwrap();
    assert_eq!(
        before3.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        vec!["m1", "m2"]
    );

    db.cleanup().await;
}

#[tokio::test]
async fn message_delivery_state_helpers() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "delivery").await;
    store
        .insert_message(NewMessage {
            id: "msg-1".into(),
            session_id: sid.clone(),
            seq: 1,
            local_id: Some("msg-1".into()),
            role: Some("user".into()),
            content: json!({"type": "text", "text": "queued prompt"}),
            created_at: 1_700_000_000_001,
        })
        .await
        .unwrap();

    // Fresh rows default to `queued`.
    let row = store.get_message(&sid, "msg-1").await.unwrap().unwrap();
    assert_eq!(row.id, "msg-1");
    assert_eq!(row.session_id, sid);
    assert_eq!(row.delivery_state, "queued");
    assert!(row.invoked_at.is_none());
    assert!(store.get_message(&sid, "missing").await.unwrap().is_none());
    assert!(
        store
            .get_message("other-session", "msg-1")
            .await
            .unwrap()
            .is_none()
    );

    // Transitions report whether a row was hit.
    assert!(
        store
            .set_message_delivery_state(&sid, "msg-1", "dispatched")
            .await
            .unwrap()
    );
    assert!(
        !store
            .set_message_delivery_state(&sid, "missing", "dispatched")
            .await
            .unwrap()
    );
    assert!(
        !store
            .set_message_delivery_state("other-session", "msg-1", "dispatched")
            .await
            .unwrap()
    );
    let row = store.get_message(&sid, "msg-1").await.unwrap().unwrap();
    assert_eq!(row.delivery_state, "dispatched");

    // Upserting content again keeps the delivery state intact.
    store
        .insert_message(NewMessage {
            id: "msg-1".into(),
            session_id: sid.clone(),
            seq: 1,
            local_id: Some("msg-1".into()),
            role: Some("user".into()),
            content: json!({"type": "text", "text": "queued prompt edited"}),
            created_at: 1_700_000_000_002,
        })
        .await
        .unwrap();
    let row = store.get_message(&sid, "msg-1").await.unwrap().unwrap();
    assert_eq!(row.delivery_state, "dispatched");
    assert_eq!(row.content["text"], "queued prompt edited");

    db.cleanup().await;
}

/// Regression (W1.5 real-browser smoke): runner stream ids like `msg-turn_1`
/// repeat across sessions, so the `messages` primary key must be scoped by
/// session. Inserting the same message id in two sessions must keep both rows
/// independent, while upserting within one session still updates in place.
#[tokio::test]
async fn messages_same_id_are_scoped_per_session() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid_a = make_session(store, "msg-pk-a").await;
    let sid_b = make_session(store, "msg-pk-b").await;

    for (sid, text) in [(&sid_a, "alpha"), (&sid_b, "beta")] {
        store
            .insert_message(NewMessage {
                id: "msg-turn_1".into(),
                session_id: sid.clone(),
                seq: 1,
                local_id: None,
                role: Some("assistant".into()),
                content: json!({ "text": text }),
                created_at: 100,
            })
            .await
            .expect("insert msg-turn_1");
    }

    let a = store.list_messages(&sid_a, 10, None).await.unwrap();
    let b = store.list_messages(&sid_b, 10, None).await.unwrap();
    assert_eq!(a.len(), 1, "session A must keep its own row: {a:?}");
    assert_eq!(b.len(), 1, "session B must keep its own row: {b:?}");
    assert_eq!(a[0].content["text"], "alpha");
    assert_eq!(b[0].content["text"], "beta");

    // Same session + id still upserts (delivery updates / re-projections).
    store
        .insert_message(NewMessage {
            id: "msg-turn_1".into(),
            session_id: sid_b.clone(),
            seq: 1,
            local_id: None,
            role: Some("assistant".into()),
            content: json!({ "text": "beta-v2" }),
            created_at: 101,
        })
        .await
        .unwrap();
    let b2 = store.list_messages(&sid_b, 10, None).await.unwrap();
    assert_eq!(b2.len(), 1);
    assert_eq!(b2[0].content["text"], "beta-v2");
    let a2 = store.list_messages(&sid_a, 10, None).await.unwrap();
    assert_eq!(
        a2[0].content["text"], "alpha",
        "A must be untouched by B upsert"
    );
}

#[tokio::test]
async fn a_metadata_key_is_kept_beside_the_rest_without_moving_the_session() {
    // A native session id handed up by a runner (H-08): one key of the
    // metadata, the others as they were, and not a change anyone made to the
    // session — `updated_at` stays, so the session does not jump in the lists.
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let row = store
        .create_session(NewSession {
            tag: Some("metadata-key".to_string()),
            agent: Some("dsh".into()),
            metadata: Some(json!({"kept": "as it was", "dshSessionId": "from the old hub"})),
            ..Default::default()
        })
        .await
        .expect("create session");
    let before = store.get_session(&row.id).await.unwrap().unwrap();

    let metadata = store
        .set_session_metadata_key(&row.id, "dshSessionId", Some("native-1"))
        .await
        .unwrap()
        .expect("the session");
    assert_eq!(
        metadata,
        json!({"kept": "as it was", "dshSessionId": "native-1"})
    );
    let after = store.get_session(&row.id).await.unwrap().unwrap();
    assert_eq!(after.metadata, Some(metadata));
    assert_eq!(
        after.updated_at, before.updated_at,
        "not a change to the session"
    );

    // Handed up again: replaced, not doubled.
    let metadata = store
        .set_session_metadata_key(&row.id, "dshSessionId", Some("native-2"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(metadata["dshSessionId"], "native-2");
    assert_eq!(metadata.as_object().unwrap().len(), 2);

    // Cleared, the rest stays.
    let metadata = store
        .set_session_metadata_key(&row.id, "dshSessionId", None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(metadata, json!({"kept": "as it was"}));

    // A session without metadata gets an object for it; a blank clears.
    let bare = make_session(store, "bare").await;
    let metadata = store
        .set_session_metadata_key(&bare, "claudeSessionId", Some("c-1"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(metadata, json!({"claudeSessionId": "c-1"}));
    let metadata = store
        .set_session_metadata_key(&bare, "claudeSessionId", Some("   "))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(metadata, json!({}));

    // No such session: said so, nothing written.
    assert_eq!(
        store
            .set_session_metadata_key("sess-nobody", "anySessionId", Some("v"))
            .await
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn session_row_holds_the_live_turn_with_the_turn_events() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "live-turn").await;
    let ts = 1_700_000_100_000_i64;

    // Dispatch writes the turn it assigned before the runner says a word.
    store
        .set_session_active_turn(&sid, Some("turn_7"), None, Some("cmd-7"), Some("msg-7"))
        .await
        .unwrap();
    let rows = store.list_sessions_with_active_turn().await.unwrap();
    let row = rows
        .iter()
        .find(|row| row.session_id == sid)
        .expect("the session row holds the live turn");
    assert_eq!(row.active_turn_id, "turn_7");
    assert_eq!(row.active_turn_started_at, None);
    assert_eq!(row.dispatched_command_id.as_deref(), Some("cmd-7"));
    assert_eq!(row.active_prompt_message_id.as_deref(), Some("msg-7"));

    // The turn's own `turn.started`, in its own transaction, says it began
    // and takes the prompt behind it.
    let mut started = BerryEvent::new(
        "evt-live-start",
        sid.as_str(),
        Channel::State,
        BerryEventPayload::TurnStarted {
            trigger: None,
            started_modes: None,
            model: None,
            attempt: None,
        },
    );
    started.turn_id = Some("turn_7".into());
    started.timestamp = ts;
    store.append_event(&sid, started).await.unwrap();
    let rows = store.list_sessions_with_active_turn().await.unwrap();
    let row = rows.iter().find(|row| row.session_id == sid).unwrap();
    assert_eq!(row.active_turn_id, "turn_7");
    assert_eq!(row.active_turn_started_at, Some(ts));
    assert_eq!(row.dispatched_command_id, None);
    assert_eq!(row.active_prompt_message_id, None);

    // A superseded turn's late end must not clear the newer turn.
    let mut stale_end = BerryEvent::new(
        "evt-live-stale-end",
        sid.as_str(),
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "cancelled".into(),
            stop_reason: Some("steer".into()),
            num_turns: None,
            duration_ms: None,
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    stale_end.turn_id = Some("turn_6".into());
    stale_end.timestamp = ts + 1;
    store.append_event(&sid, stale_end).await.unwrap();
    let rows = store.list_sessions_with_active_turn().await.unwrap();
    let row = rows.iter().find(|row| row.session_id == sid).unwrap();
    assert_eq!(
        row.active_turn_id, "turn_7",
        "a stale end cleared the live turn"
    );

    // The runner accepted the command: no longer waiting for a receipt.
    store
        .set_session_active_turn(&sid, Some("turn_8"), None, Some("cmd-8"), Some("msg-8"))
        .await
        .unwrap();
    assert_eq!(store.clear_dispatched_command("cmd-8").await.unwrap(), 1);
    let rows = store.list_sessions_with_active_turn().await.unwrap();
    let row = rows.iter().find(|row| row.session_id == sid).unwrap();
    assert_eq!(row.dispatched_command_id, None);
    assert_eq!(row.active_turn_id, "turn_8");

    // The turn's own end clears it, in the same transaction as the event.
    let mut ended = BerryEvent::new(
        "evt-live-end",
        sid.as_str(),
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "completed".into(),
            stop_reason: Some("end_turn".into()),
            num_turns: Some(1),
            duration_ms: Some(10),
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    ended.turn_id = Some("turn_8".into());
    ended.timestamp = ts + 10;
    store.append_event(&sid, ended).await.unwrap();
    let rows = store.list_sessions_with_active_turn().await.unwrap();
    assert!(
        !rows.iter().any(|row| row.session_id == sid),
        "the ended turn stayed on the row"
    );
    // A row the hub wrote with no turn id is cleared by an end that names none.
    store
        .set_session_active_turn(&sid, Some("turn_9"), Some(ts), None, None)
        .await
        .unwrap();
    let mut unnamed = BerryEvent::new(
        "evt-live-end-none",
        sid.as_str(),
        Channel::State,
        BerryEventPayload::TurnEnded {
            outcome: "failed".into(),
            stop_reason: Some("runner_restarted".into()),
            num_turns: None,
            duration_ms: None,
            error: Some("runner_restarted".into()),

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        },
    );
    unnamed.timestamp = ts + 20;
    store.append_event(&sid, unnamed).await.unwrap();
    let rows = store.list_sessions_with_active_turn().await.unwrap();
    assert!(!rows.iter().any(|row| row.session_id == sid));

    db.cleanup().await;
}

#[tokio::test]
async fn product_columns_mirror_metadata_and_the_list_uses_columns() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let row = store
        .create_session(NewSession {
            tag: Some("product-columns".to_string()),
            agent: Some("claude".into()),
            metadata: Some(json!({
                "globalPinned": true,
                "modelReasoningEffort": "high",
                "claudeSessionId": "c-1"
            })),
            ..Default::default()
        })
        .await
        .expect("create session");
    let sid = row.id.clone();
    assert!(row.global_pinned);
    assert_eq!(row.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(row.native_session_id.as_deref(), Some("c-1"));
    assert_eq!(row.native_session_agent.as_deref(), Some("claude"));

    // The list reads the column: drift the metadata only, and the column
    // still decides the pin filter and order (no JSON parsing in the list SQL).
    sqlx::query("UPDATE sessions SET global_pinned = 0 WHERE id = ?")
        .bind(&sid)
        .execute(store.pool())
        .await
        .unwrap();
    let pinned_only = store
        .list_sessions_filtered(
            None,
            50,
            berry_store::SessionListFilter {
                pinned: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        !pinned_only.iter().any(|row| row.id == sid),
        "the list read metadata instead of the global_pinned column"
    );

    // Concurrent patches of two different keys: neither clobbers the other,
    // and each updates its own column.
    let store_a = store.clone();
    let store_b = store.clone();
    let patch_pin = json!({"globalPinned": true});
    let patch_effort = json!({"modelReasoningEffort": "low"});
    let (a, b) = tokio::join!(
        store_a.patch_session_metadata(&sid, &patch_pin),
        store_b.patch_session_metadata(&sid, &patch_effort),
    );
    a.unwrap();
    b.unwrap();
    let row = store.get_session(&sid).await.unwrap().unwrap();
    assert!(row.global_pinned);
    assert_eq!(row.reasoning_effort.as_deref(), Some("low"));
    let metadata = row.metadata.as_ref().unwrap();
    assert_eq!(metadata["globalPinned"], json!(true));
    assert_eq!(metadata["modelReasoningEffort"], json!("low"));
    assert_eq!(
        metadata["claudeSessionId"],
        json!("c-1"),
        "untouched key kept"
    );
    let pinned_only = store
        .list_sessions_filtered(
            None,
            50,
            berry_store::SessionListFilter {
                pinned: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(pinned_only.iter().any(|row| row.id == sid));

    // Effort setter writes the column and both old-Web metadata names.
    store
        .set_session_effort(&sid, Some("medium"))
        .await
        .unwrap();
    let row = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(row.reasoning_effort.as_deref(), Some("medium"));
    let metadata = row.metadata.as_ref().unwrap();
    assert_eq!(metadata["modelReasoningEffort"], json!("medium"));
    assert_eq!(metadata["effort"], json!("medium"));
    store.set_session_effort(&sid, None).await.unwrap();
    let row = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(row.reasoning_effort, None);

    // Native session id: the column drives the by-native-id lookup; clearing
    // removes it from both the column and the metadata key.
    let found = store.sessions_by_native_id("", "claude").await.unwrap();
    assert!(found.is_empty(), "no machine -> no rows: {found:?}");
    sqlx::query("UPDATE sessions SET machine_id = 'm-1' WHERE id = ?")
        .bind(&sid)
        .execute(store.pool())
        .await
        .unwrap();
    let found = store.sessions_by_native_id("m-1", "claude").await.unwrap();
    assert_eq!(found, vec![(sid.clone(), "c-1".to_string())]);
    store
        .set_session_native_id(&sid, "claude", Some("c-2"))
        .await
        .unwrap();
    let row = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(row.native_session_id.as_deref(), Some("c-2"));
    assert_eq!(
        row.metadata.as_ref().unwrap()["claudeSessionId"],
        json!("c-2")
    );
    store
        .set_session_native_id(&sid, "claude", None)
        .await
        .unwrap();
    let row = store.get_session(&sid).await.unwrap().unwrap();
    assert_eq!(row.native_session_id, None);
    assert_eq!(row.native_session_agent, None);
    assert!(
        row.metadata
            .as_ref()
            .unwrap()
            .get("claudeSessionId")
            .is_none()
    );
    assert!(
        store
            .sessions_by_native_id("m-1", "claude")
            .await
            .unwrap()
            .is_empty()
    );

    db.cleanup().await;
}

#[tokio::test]
async fn message_moves_to_dispatched_when_the_command_is_accepted() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "accepted").await;
    let msg = NewMessage {
        id: "cm-1".to_string(),
        session_id: sid.clone(),
        seq: 0,
        local_id: Some("cm-1".to_string()),
        role: Some("user".to_string()),
        content: json!({"type": "text", "text": "hi"}),
        created_at: 1_700_000_000_000,
    };
    store.insert_message_next_seq(msg).await.unwrap();
    store
        .set_message_delivery_state(&sid, "cm-1", "sent")
        .await
        .unwrap();
    store
        .set_session_active_turn(&sid, Some("turn_5"), None, Some("cmd-5"), Some("cm-1"))
        .await
        .unwrap();

    // Handed over without a receipt yet: the recovery scan still sees it.
    let untaken = store
        .list_untaken_dispatched_prompts(&sid, i64::MAX, 0)
        .await
        .unwrap();
    assert_eq!(
        untaken,
        vec![("cm-1".to_string(), Some("cm-1".to_string()))]
    );
    assert_eq!(
        store
            .get_message(&sid, "cm-1")
            .await
            .unwrap()
            .unwrap()
            .delivery_state,
        "sent"
    );

    // The runner accepted it: the message becomes dispatched and the row
    // stops waiting for the receipt, in one step.
    assert_eq!(store.accept_dispatched_command("cmd-5").await.unwrap(), 1);
    assert_eq!(
        store
            .get_message(&sid, "cm-1")
            .await
            .unwrap()
            .unwrap()
            .delivery_state,
        "dispatched"
    );
    let rows = store.list_sessions_with_active_turn().await.unwrap();
    let row = rows.iter().find(|row| row.session_id == sid).unwrap();
    assert_eq!(row.dispatched_command_id, None);
    assert_eq!(row.active_turn_id, "turn_5");
    // (It is still an untaken prompt until `turn.started` notes `invoked_at`.)
    // A second receipt for the same command changes nothing.
    assert_eq!(store.accept_dispatched_command("cmd-5").await.unwrap(), 0);

    db.cleanup().await;
}
