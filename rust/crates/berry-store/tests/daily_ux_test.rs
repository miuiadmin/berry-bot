//! Daily UX parity tests (B-07 title, B-08 archive purge, B-09 read state,
//! B-10 pin, B-04 message deletion/truncation). Skipped when
//! BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, StreamRef};
use berry_store::{
    ArchivedSessionPurge, MessageDeleteOutcome, NewMessage, NewSession, SessionArchiveFilter,
    SessionListFilter, Store, StoreError,
};
use common::TempDb;
use serde_json::json;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

async fn create(store: &Store, id: &str) -> berry_store::SessionRow {
    store
        .create_session(NewSession {
            id: Some(id.to_string()),
            machine_id: Some("m1".into()),
            ..Default::default()
        })
        .await
        .expect("create session")
}

fn delta(event_id: &str, session_id: &str, text: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::Transcript,
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: text.to_string(),
            revision: None,
        },
    )
}

fn title_event(event_id: &str, session_id: &str, title: &str) -> BerryEvent {
    BerryEvent::new(
        event_id,
        session_id,
        Channel::State,
        BerryEventPayload::SessionTitleChanged {
            title: title.to_string(),

            previous_title: None,
            actor: None,
            reason: None,
            cleared: None,
            applied: None,
            locked: None,
            rename_id: None,
        },
    )
}

fn message(id: &str, session_id: &str, seq: i64, text: &str) -> NewMessage {
    NewMessage {
        id: id.to_string(),
        session_id: session_id.to_string(),
        seq,
        local_id: None,
        role: Some("assistant".to_string()),
        content: json!({"type": "text", "text": text}),
        created_at: 1_700_000_000_000 + seq,
    }
}

#[tokio::test]
async fn title_auto_manual_lock_and_event_sync() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    // Auto title only fills an empty unlocked title once.
    create(store, "t1").await;
    assert!(
        store
            .auto_set_session_title("t1", "First prompt")
            .await
            .unwrap()
    );
    let row = store.get_session("t1").await.unwrap().unwrap();
    assert_eq!(row.title.as_deref(), Some("First prompt"));
    assert!(!row.title_locked);
    assert!(
        !store
            .auto_set_session_title("t1", "Second prompt")
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .get_session("t1")
            .await
            .unwrap()
            .unwrap()
            .title
            .as_deref(),
        Some("First prompt")
    );

    // Manual rename locks the title; auto suggestion never overwrites it.
    create(store, "t2").await;
    store
        .set_session_title_manual("t2", "Manual Name")
        .await
        .unwrap();
    let row = store.get_session("t2").await.unwrap().unwrap();
    assert_eq!(row.title.as_deref(), Some("Manual Name"));
    assert!(row.title_locked);
    assert!(
        !store
            .auto_set_session_title("t2", "Auto Name")
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .get_session("t2")
            .await
            .unwrap()
            .unwrap()
            .title
            .as_deref(),
        Some("Manual Name")
    );

    // Clearing releases the lock and allows automatic titling again.
    store.clear_session_title("t2").await.unwrap();
    let row = store.get_session("t2").await.unwrap().unwrap();
    assert!(row.title.is_none());
    assert!(!row.title_locked);
    assert!(
        store
            .auto_set_session_title("t2", "Auto Again")
            .await
            .unwrap()
    );
    assert_eq!(
        store
            .get_session("t2")
            .await
            .unwrap()
            .unwrap()
            .title
            .as_deref(),
        Some("Auto Again")
    );

    // `session.title.changed` event syncs the title when unlocked...
    create(store, "t3").await;
    store
        .append_event("t3", title_event("e-title", "t3", "From Agent"))
        .await
        .unwrap();
    assert_eq!(
        store
            .get_session("t3")
            .await
            .unwrap()
            .unwrap()
            .title
            .as_deref(),
        Some("From Agent")
    );

    // ...but never overwrites a manually locked title.
    store
        .set_session_title_manual("t3", "Locked")
        .await
        .unwrap();
    store
        .append_event("t3", title_event("e-title-2", "t3", "Agent Again"))
        .await
        .unwrap();
    let row = store.get_session("t3").await.unwrap().unwrap();
    assert_eq!(row.title.as_deref(), Some("Locked"));
    assert!(row.title_locked);

    // Unknown session -> SessionNotFound.
    assert!(matches!(
        store.set_session_title_manual("missing", "x").await,
        Err(StoreError::SessionNotFound(_))
    ));
    assert!(matches!(
        store.clear_session_title("missing").await,
        Err(StoreError::SessionNotFound(_))
    ));
    assert!(matches!(
        store.set_session_pinned("missing", true).await,
        Err(StoreError::SessionNotFound(_))
    ));

    db.cleanup().await;
}

#[tokio::test]
async fn pin_orders_first_and_filters_archive_and_pin() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    create(store, "s-old").await;
    create(store, "s-mid").await;
    create(store, "s-new").await;
    // Deterministic updated_at ordering: s-old < s-mid < s-new.
    for (id, ts) in [("s-old", 1000_i64), ("s-mid", 2000), ("s-new", 3000)] {
        sqlx::query("UPDATE sessions SET updated_at = ? WHERE id = ?")
            .bind(ts)
            .bind(id)
            .execute(store.pool())
            .await
            .unwrap();
    }

    // Unpinned order is updated_at DESC.
    let ids: Vec<String> = store
        .list_sessions(None, 10)
        .await
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(ids, vec!["s-new", "s-mid", "s-old"]);

    // Pin the oldest -> pinned sorts first.
    store.set_session_pinned("s-old", true).await.unwrap();
    let ids: Vec<String> = store
        .list_sessions(None, 10)
        .await
        .unwrap()
        .into_iter()
        .map(|s| s.id)
        .collect();
    assert_eq!(ids, vec!["s-old", "s-new", "s-mid"]);
    let pinned = store.get_session("s-old").await.unwrap().unwrap();
    assert!(pinned.pinned);
    assert!(pinned.pinned_at.is_some());
    let other = store.get_session("s-new").await.unwrap().unwrap();
    assert!(!other.pinned);
    assert!(other.pinned_at.is_none());

    // Filter pinned true / false.
    let only_pinned = store
        .list_sessions_filtered(
            None,
            10,
            SessionListFilter {
                archived: SessionArchiveFilter::All,
                pinned: Some(true),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        only_pinned
            .iter()
            .map(|s| s.id.as_str())
            .collect::<Vec<_>>(),
        vec!["s-old"]
    );
    let unpinned = store
        .list_sessions_filtered(
            None,
            10,
            SessionListFilter {
                archived: SessionArchiveFilter::All,
                pinned: Some(false),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        unpinned.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec!["s-new", "s-mid"]
    );

    // Unpin clears pinned_at.
    store.set_session_pinned("s-old", false).await.unwrap();
    let row = store.get_session("s-old").await.unwrap().unwrap();
    assert!(!row.pinned);
    assert!(row.pinned_at.is_none());

    // Archive s-mid: archived filters.
    sqlx::query("UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = 's-mid'")
        .bind(5000_i64)
        .execute(store.pool())
        .await
        .unwrap();
    let archived_only = store
        .list_sessions_filtered(
            None,
            10,
            SessionListFilter {
                archived: SessionArchiveFilter::ArchivedOnly,
                pinned: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        archived_only
            .iter()
            .map(|s| s.id.as_str())
            .collect::<Vec<_>>(),
        vec!["s-mid"]
    );
    // After unpin, `set_session_pinned` touched s-old.updated_at (now newest),
    // so the non-archived order is s-old then s-new.
    let excluded = store
        .list_sessions_filtered(
            None,
            10,
            SessionListFilter {
                archived: SessionArchiveFilter::ExcludeArchived,
                pinned: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(
        excluded.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec!["s-old", "s-new"]
    );
    // Namespace filter still applies.
    assert!(
        store
            .list_sessions(Some("other-ns"), 10)
            .await
            .unwrap()
            .is_empty()
    );

    db.cleanup().await;
}

#[tokio::test]
async fn read_state_is_per_reader_and_tracks_watermark() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "r1").await;
    for i in 1..=3 {
        store
            .append_event("r1", delta(&format!("e{i}"), "r1", "x"))
            .await
            .unwrap();
    }

    assert!(
        store
            .get_read_state("r1", "user:a")
            .await
            .unwrap()
            .is_none()
    );
    let row = store
        .set_read_state("r1", "default", "user:a", Some("a"), 2)
        .await
        .unwrap();
    assert_eq!(row.last_read_seq, 2);
    assert_eq!(row.user_id.as_deref(), Some("a"));
    assert!(row.last_read_at > 0);

    // Another reader (and admin) is independent.
    assert!(
        store
            .get_read_state("r1", "user:b")
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.get_read_state("r1", "admin").await.unwrap().is_none());
    store
        .set_read_state("r1", "default", "user:b", Some("b"), 3)
        .await
        .unwrap();
    assert_eq!(
        store
            .get_read_state("r1", "user:a")
            .await
            .unwrap()
            .unwrap()
            .last_read_seq,
        2
    );
    assert_eq!(
        store
            .get_read_state("r1", "user:b")
            .await
            .unwrap()
            .unwrap()
            .last_read_seq,
        3
    );
    assert!(store.get_read_state("r1", "admin").await.unwrap().is_none());

    // Upsert moves the watermark forward; a stale lower write is ignored.
    let row = store
        .set_read_state("r1", "default", "user:a", Some("a"), 3)
        .await
        .unwrap();
    assert_eq!(row.last_read_seq, 3);
    let row = store
        .set_read_state("r1", "default", "user:a", Some("a"), 0)
        .await
        .unwrap();
    assert_eq!(row.last_read_seq, 3);

    let manual = store
        .set_manual_unread("r1", "default", "user:a", Some("a"), true, 0)
        .await
        .unwrap();
    assert!(manual.manual_unread);
    assert_eq!(manual.last_read_seq, 3, "manual unread keeps the watermark");
    let manual_version = manual.version;
    let cleared = store
        .set_manual_unread("r1", "default", "user:a", Some("a"), false, 0)
        .await
        .unwrap();
    assert!(!cleared.manual_unread);
    assert!(cleared.version > manual_version);
    let cleared_read = store
        .set_read_state("r1", "default", "user:a", Some("a"), 3)
        .await
        .unwrap();
    assert!(!cleared_read.manual_unread);
    assert!(cleared_read.version > cleared.version);

    let seqs = store.read_state_seqs_for_reader("user:a").await.unwrap();
    assert_eq!(seqs.get("r1"), Some(&3));
    let b = store.read_state_seqs_for_reader("user:b").await.unwrap();
    assert_eq!(b.get("r1"), Some(&3));

    db.cleanup().await;
}

#[tokio::test]
async fn ack_read_state_is_monotonic_and_never_conflicts() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "ack").await;

    // First read creates the row at the epoch anchor + 1.
    let first = store
        .ack_read_state("ack", "default", "user:a", Some("a"), 7, None, 0)
        .await
        .unwrap();
    assert_eq!(first.last_read_seq, 7);
    assert_eq!(first.version, 2);
    assert!(!first.manual_unread);

    // A lower acknowledgement with the current version changes nothing.
    let lowered = store
        .ack_read_state("ack", "default", "user:a", Some("a"), 3, Some(2), 0)
        .await
        .unwrap();
    assert_eq!(lowered.last_read_seq, 7);
    assert_eq!(lowered.version, 2);

    // Manual unread -> version 3. A stale read still advances the watermark
    // (to 12) but keeps the flag it never observed, stepping the version by
    // exactly one (4) — not by the size of the revision jump.
    let manual = store
        .set_manual_unread("ack", "default", "user:a", Some("a"), true, 0)
        .await
        .unwrap();
    assert_eq!(manual.version, 3);
    let stale = store
        .ack_read_state("ack", "default", "user:a", Some("a"), 12, Some(2), 0)
        .await
        .unwrap();
    assert_eq!(stale.last_read_seq, 12);
    assert!(stale.manual_unread);
    assert_eq!(stale.version, 4);

    // The read that observed version 4 clears the flag and steps to 5.
    let cleared = store
        .ack_read_state("ack", "default", "user:a", Some("a"), 12, Some(4), 0)
        .await
        .unwrap();
    assert!(!cleared.manual_unread);
    assert_eq!(cleared.version, 5);

    // A fresh row in a later epoch is anchored above the old synthesized scheme.
    let anchored = store
        .ack_read_state("ack", "default", "user:b", Some("b"), 0, None, 2)
        .await
        .unwrap();
    assert_eq!(anchored.version, 2_000_000_002);

    db.cleanup().await;
}

#[tokio::test]
async fn message_delete_closure_and_truncate() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    create(store, "msg-s").await;
    create(store, "msg-other").await;

    // e1: "zebra" (unique seq 1), e2: "second" (seq 2), e2-dup: same seq 2,
    // u1: user message with local_id "cm-u" (seq 100), other session message.
    store
        .insert_message(message("m1", "msg-s", 1, "zebra crossing"))
        .await
        .unwrap();
    store
        .insert_message(message("m2", "msg-s", 2, "second message"))
        .await
        .unwrap();
    store
        .insert_message(message("m2-dup", "msg-s", 2, "duplicate seq"))
        .await
        .unwrap();
    store
        .insert_message(NewMessage {
            local_id: Some("cm-u".into()),
            role: Some("user".into()),
            ..message("u1", "msg-s", 100, "user prompt")
        })
        .await
        .unwrap();
    store
        .insert_message(message("o1", "msg-other", 1, "zebra other"))
        .await
        .unwrap();
    // A queued prompt row matching u1's local_id should be removed with it.
    store
        .enqueue_prompt("msg-s", "cm-u", "cmd-u", "user prompt", None, 1)
        .await
        .unwrap();

    // Full-text index works before deletion.
    let hits = store
        .search_messages("zebra", Some("msg-s"), None, 10)
        .await
        .unwrap();
    assert_eq!(
        hits.iter()
            .map(|h| h.message_id.as_str())
            .collect::<Vec<_>>(),
        vec!["m1"]
    );

    // Delete m1 (unique seq, no local_id) -> only m1, search row + tombstone.
    let out = store.delete_message("msg-s", "m1").await.unwrap();
    assert_eq!(
        out,
        MessageDeleteOutcome {
            deleted_message_ids: vec!["m1".to_string()],
            deleted_count: 1,
            expanded_reason: None,
        }
    );
    assert!(store.get_message("msg-s", "m1").await.unwrap().is_none());
    assert!(
        store
            .search_messages("zebra", Some("msg-s"), None, 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        store.list_deleted_message_ids("msg-s").await.unwrap(),
        vec!["m1"]
    );
    // Other session's message with the same text is untouched.
    assert_eq!(
        store
            .search_messages("zebra", Some("msg-other"), None, 10)
            .await
            .unwrap()
            .len(),
        1
    );

    // Deleting m2 expands to the duplicate same-seq row.
    let out = store.delete_message("msg-s", "m2").await.unwrap();
    let mut ids = out.deleted_message_ids.clone();
    ids.sort();
    assert_eq!(ids, vec!["m2", "m2-dup"]);
    assert_eq!(out.deleted_count, 2);
    assert_eq!(out.expanded_reason.as_deref(), Some("projection_group"));
    assert!(store.get_message("msg-s", "m2").await.unwrap().is_none());

    // Deleting u1 (unique local_id row) drops the matching queued prompt too.
    let out = store.delete_message("msg-s", "u1").await.unwrap();
    assert_eq!(out.deleted_count, 1, "{out:?}");
    assert_eq!(out.deleted_message_ids, vec!["u1".to_string()]);
    assert_eq!(store.count_queued_prompts("msg-s").await.unwrap(), 0);

    // Missing target -> MessageNotFound.
    assert!(matches!(
        store.delete_message("msg-s", "nope").await,
        Err(StoreError::MessageNotFound(_))
    ));

    // Truncate from seq 20 deletes remaining rows >= 20 (m2-dup seq 2 stays = id m2-dup? it was deleted). Let's seed fresh rows.
    create(store, "trunc-s").await;
    store
        .insert_message(message("t1", "trunc-s", 1, "keep one"))
        .await
        .unwrap();
    store
        .insert_message(message("t2", "trunc-s", 2, "drop two"))
        .await
        .unwrap();
    store
        .insert_message(message("t3", "trunc-s", 3, "drop three"))
        .await
        .unwrap();
    let out = store.truncate_messages("trunc-s", 2).await.unwrap();
    assert_eq!(
        out.deleted_message_ids,
        vec!["t2".to_string(), "t3".to_string()]
    );
    assert_eq!(out.deleted_count, 2);
    assert_eq!(out.expanded_reason, None);
    assert!(store.get_message("trunc-s", "t1").await.unwrap().is_some());
    assert!(store.get_message("trunc-s", "t2").await.unwrap().is_none());
    assert!(
        store
            .search_messages("drop two", Some("trunc-s"), None, 10)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        store.list_deleted_message_ids("trunc-s").await.unwrap(),
        vec!["t2", "t3"]
    );
    assert!(matches!(
        store.truncate_messages("trunc-s", -1).await,
        Err(StoreError::InvalidEvent(_))
    ));

    db.cleanup().await;
}

#[tokio::test]
async fn archived_sessions_purge_cascades_and_skips_busy() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    for id in ["arch-old", "arch-recent", "active-old", "arch-queued"] {
        create(store, id).await;
    }
    for id in ["arch-queued", "arch-recent", "active-old"] {
        store
            .append_event(id, delta(&format!("ev-{id}"), id, "x"))
            .await
            .unwrap();
    }
    store
        .insert_message(message("pm1", "arch-old", 1, "purge me"))
        .await
        .unwrap();
    store
        .set_read_state("arch-old", "default", "user:a", Some("a"), 0)
        .await
        .unwrap();
    store
        .put_scratchlist("arch-old", "default", "draft", &[], 1)
        .await
        .unwrap();
    store
        .enqueue_prompt("arch-queued", "cm-q", "cmd-q", "queued", None, 1)
        .await
        .unwrap();
    // Duplicate event on arch-queued so its event cascade count is non-trivial.
    store
        .insert_message(message("pm2", "arch-queued", 1, "queued row"))
        .await
        .unwrap();

    sqlx::query("UPDATE sessions SET status = 'archived', updated_at = 100 WHERE id = 'arch-old'")
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query(
        "UPDATE sessions SET status = 'archived', updated_at = 500 WHERE id = 'arch-recent'",
    )
    .execute(store.pool())
    .await
    .unwrap();
    sqlx::query("UPDATE sessions SET status = 'active', updated_at = 100 WHERE id = 'active-old'")
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query(
        "UPDATE sessions SET status = 'archived', updated_at = 100 WHERE id = 'arch-queued'",
    )
    .execute(store.pool())
    .await
    .unwrap();

    // cutoff 300 -> only arch-old is eligible (arch-queued skipped for queue,
    // arch-recent too new, active-old not archived).
    let report = store.delete_archived_sessions(300).await.unwrap();
    assert_eq!(
        report,
        ArchivedSessionPurge {
            sessions: 1,
            events: 0,
            event_heads: 0,
            messages: 1,
            message_search: 1,
            session_state: 0,
            tool_records: 0,
            scratchlists: 1,
            drafts: 0,
            queue_items: 0,
            turn_jobs: 0,
            read_states: 1,
            deleted_messages: 0,
            turns: 0,
            commands: 0,
            files: 0,
            file_uploads: 0,
            observations: 0,
        }
    );
    assert!(store.get_session("arch-old").await.unwrap().is_none());
    assert!(
        store
            .get_message("arch-old", "pm1")
            .await
            .unwrap()
            .is_none()
    );
    assert!(store.get_scratchlist("arch-old").await.unwrap().is_none());
    assert!(
        store
            .get_read_state("arch-old", "user:a")
            .await
            .unwrap()
            .is_none()
    );
    // Sentinels survive.
    assert!(store.get_session("arch-recent").await.unwrap().is_some());
    assert!(store.get_session("active-old").await.unwrap().is_some());
    assert!(store.get_session("arch-queued").await.unwrap().is_some());
    assert_eq!(store.count_queued_prompts("arch-queued").await.unwrap(), 1);

    // delete_session_cascade removes every owned row for a session.
    let cascade = store.delete_session_cascade("arch-queued").await.unwrap();
    assert_eq!(cascade.sessions, 1);
    assert_eq!(cascade.events, 1);
    assert_eq!(cascade.event_heads, 1);
    assert_eq!(cascade.messages, 1);
    assert_eq!(cascade.message_search, 1);
    assert_eq!(cascade.queue_items, 1);
    assert!(store.get_session("arch-queued").await.unwrap().is_none());
    assert_eq!(store.count_events("arch-queued").await.unwrap(), 0);

    // Every session deleted here leaves a tombstone, so an import of the old
    // installation cannot bring it back; a session brought back on purpose
    // has its tombstone forgotten.
    let mut deleted = store.list_deleted_session_ids().await.unwrap();
    assert_eq!(
        deleted,
        ["arch-old", "arch-queued"]
            .into_iter()
            .map(str::to_string)
            .collect(),
        "the purge and the cascade each leave a tombstone"
    );
    assert_eq!(store.forget_deleted_session("arch-old").await.unwrap(), 1);
    deleted.remove("arch-old");
    assert_eq!(store.list_deleted_session_ids().await.unwrap(), deleted);
    // A session that is not there leaves nothing behind.
    assert_eq!(
        store
            .delete_session_cascade("never-was")
            .await
            .unwrap()
            .sessions,
        0
    );
    assert_eq!(store.list_deleted_session_ids().await.unwrap(), deleted);
    assert_eq!(store.forget_deleted_session("arch-old").await.unwrap(), 0);

    db.cleanup().await;
}
