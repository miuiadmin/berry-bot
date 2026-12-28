//! Projected-message ordering / pagination tests (W2-1).
//!
//! The `messages` table uses one per-session monotonically increasing `seq`
//! allocated at insertion time (`insert_message_next_seq`). These tests pin:
//! monotonic allocation, idempotent retry seq preservation, legacy explicit
//! seq interop, concurrency (session row lock), queued-prompt re-sequencing at
//! dispatch, and `before` / `after` / range pagination.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use std::sync::Arc;

use berry_store::{NewMessage, NewSession, Store};
use common::TempDb;
use serde_json::json;
use sqlx::Row;
use tokio::sync::Barrier;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

async fn make_session(store: &Store, name: &str) -> String {
    store
        .create_session(NewSession {
            tag: Some(name.to_string()),
            agent: Some("claude".into()),
            ..Default::default()
        })
        .await
        .expect("create session")
        .id
}

fn msg(id: &str, session_id: &str, seq: i64, role: &str, text: &str) -> NewMessage {
    NewMessage {
        id: id.to_string(),
        session_id: session_id.to_string(),
        seq,
        local_id: None,
        role: Some(role.to_string()),
        content: json!({"type": "text", "text": text}),
        created_at: 1_700_000_000_000 + seq,
    }
}

async fn search_seq(store: &Store, session_id: &str, message_id: &str) -> Option<(i64, String)> {
    let row =
        sqlx::query("SELECT seq, text FROM message_search WHERE session_id = ? AND message_id = ?")
            .bind(session_id)
            .bind(message_id)
            .fetch_optional(store.pool())
            .await
            .expect("query message_search");
    row.map(|row| (row.get("seq"), row.get("text")))
}

#[tokio::test]
async fn next_seq_allocates_monotonic_and_retry_keeps_original_seq() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "next-seq").await;

    // `new.seq` is ignored: the store assigns MAX(seq) + 1 under the lock.
    for (id, text, ignored_seq) in [
        ("m1", "first", 999),
        ("m2", "second", 1),
        ("m3", "third", 0),
    ] {
        let seq = store
            .insert_message_next_seq(msg(id, &sid, ignored_seq, "user", text))
            .await
            .unwrap();
        assert!(seq > 0, "allocated seq must be positive");
    }
    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    let seqs: Vec<i64> = rows.iter().map(|r| r.seq).collect();
    let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(seqs, vec![1, 2, 3]);
    assert_eq!(ids, vec!["m1", "m2", "m3"]);
    assert_eq!(search_seq(store, &sid, "m2").await.unwrap().0, 2);

    // Re-projecting the same (session, id) updates content in place and keeps
    // the original seq — a retry/re-settle never jumps later in the timeline.
    let retry_seq = store
        .insert_message_next_seq(msg("m2", &sid, 777, "user", "second edited"))
        .await
        .unwrap();
    assert_eq!(retry_seq, 2, "retry must preserve the original seq");
    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.id.as_str(), r.seq))
            .collect::<Vec<_>>(),
        vec![("m1", 1), ("m2", 2), ("m3", 3)]
    );
    assert_eq!(rows[1].content["text"], "second edited");
    let (search_seq_value, search_text) = search_seq(store, &sid, "m2").await.unwrap();
    assert_eq!(
        search_seq_value, 2,
        "message_search.seq matches the row seq"
    );
    assert_eq!(search_text, "second edited");

    // New rows still continue after the max, unaffected by the retry.
    let m4 = store
        .insert_message_next_seq(msg("m4", &sid, 0, "assistant", "fourth"))
        .await
        .unwrap();
    assert_eq!(m4, 4);

    // Sessions are independent sequence spaces.
    let other = make_session(store, "next-seq-other").await;
    let other_first = store
        .insert_message_next_seq(msg("m1", &other, 0, "user", "other first"))
        .await
        .unwrap();
    assert_eq!(other_first, 1, "other session starts its own seq at 1");

    db.cleanup().await;
}

#[tokio::test]
async fn a_second_answer_under_a_taken_id_keeps_the_first() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "answer-ids").await;
    let answer = |text: &str| msg("msg-turn_1", &sid, 0, "assistant", text);

    // A runner's first turn.
    let first = store
        .insert_message_next_seq(answer("the old answer"))
        .await
        .unwrap();
    // The same answer delivered again: one row, brought up to date.
    let again = store
        .insert_message_next_seq(answer("the old answer"))
        .await
        .unwrap();
    assert_eq!(again, first);

    // A restarted runner's first turn: its id is made from the turn's number,
    // so it is the id of the answer already there. The old answer stays, under
    // an id of its own; the new one has the plain id, the one its live row
    // carries.
    let second = store
        .insert_message_next_seq(answer("the new answer"))
        .await
        .unwrap();
    assert_eq!(
        second,
        first + 1,
        "the new answer is the session's next row"
    );

    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    let shown: Vec<(&str, &str)> = rows
        .iter()
        .map(|row| (row.id.as_str(), row.content["text"].as_str().unwrap_or("")))
        .collect();
    assert_eq!(
        shown,
        vec![
            ("msg-turn_1~1700000000000", "the old answer"),
            ("msg-turn_1", "the new answer"),
        ]
    );
    let (kept, _) = search_seq(store, &sid, "msg-turn_1~1700000000000")
        .await
        .expect("the old answer is still searchable under its own id");
    assert_eq!(kept, first);
    assert_eq!(
        search_seq(store, &sid, "msg-turn_1")
            .await
            .map(|(seq, _)| seq),
        Some(second)
    );

    // A prompt that is projected again is the same prompt, not another one
    // taking an id: it is brought up to date in place.
    store
        .insert_message_next_seq(msg("local-1", &sid, 0, "user", "hello"))
        .await
        .unwrap();
    store
        .insert_message_next_seq(msg("local-1", &sid, 0, "user", "hello edited"))
        .await
        .unwrap();
    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(rows.len(), 3, "no row was added for the prompt");
    assert_eq!(rows[2].id, "local-1");
    assert_eq!(rows[2].content["text"], "hello edited");

    db.cleanup().await;
}

#[tokio::test]
async fn legacy_explicit_seq_rows_keep_seq_and_new_messages_continue_after_max() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "legacy-seq").await;

    // Legacy importer rows: explicit seq in the old unified (interleaved
    // user/assistant) sequence, e.g. 54712..67156 from the real snapshot.
    for (id, seq, role, text) in [
        ("legacy-u1", 54712, "user", "你好"),
        ("legacy-a1", 54713, "assistant", "你好！"),
        ("legacy-u2", 67150, "user", "last legacy user"),
        ("legacy-a2", 67156, "assistant", "last legacy assistant"),
    ] {
        store
            .insert_message(msg(id, &sid, seq, role, text))
            .await
            .unwrap();
    }
    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.id.as_str(), r.seq))
            .collect::<Vec<_>>(),
        vec![
            ("legacy-u1", 54712),
            ("legacy-a1", 54713),
            ("legacy-u2", 67150),
            ("legacy-a2", 67156),
        ],
        "explicit legacy seq values must be preserved untouched"
    );

    // First live projected message continues right after the legacy maximum
    // instead of colliding with or reordering legacy rows.
    let new_user = store
        .insert_message_next_seq(msg("new-u1", &sid, 0, "user", "after import"))
        .await
        .unwrap();
    assert_eq!(new_user, 67157);
    let new_assistant = store
        .insert_message_next_seq(msg("new-a1", &sid, 0, "assistant", "reply after import"))
        .await
        .unwrap();
    assert_eq!(new_assistant, 67158);

    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.id.as_str(), r.seq))
            .collect::<Vec<_>>(),
        vec![
            ("legacy-u1", 54712),
            ("legacy-a1", 54713),
            ("legacy-u2", 67150),
            ("legacy-a2", 67156),
            ("new-u1", 67157),
            ("new-a1", 67158),
        ]
    );

    // `insert_message` keeps its explicit-seq upsert contract for importers/fork.
    store
        .insert_message(msg("legacy-u1", &sid, 54799, "user", "legacy moved"))
        .await
        .unwrap();
    let row = store.get_message(&sid, "legacy-u1").await.unwrap().unwrap();
    assert_eq!(
        row.seq, 54799,
        "explicit insert_message still writes its seq"
    );
    assert_eq!(row.content["text"], "legacy moved");

    // The legacy explicit seq upsert is below the current maximum (67158 from
    // `new-a1`), so allocation still continues after the true session maximum.
    let next = store
        .insert_message_next_seq(msg(
            "new-u2",
            &sid,
            0,
            "user",
            "continues after explicit upsert",
        ))
        .await
        .unwrap();
    assert_eq!(next, 67159);

    db.cleanup().await;
}

#[tokio::test]
async fn concurrent_next_seq_inserts_never_collide() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = db.store.clone();
    let sid = make_session(&store, "concurrent-seq").await;

    const N: usize = 12;
    let barrier = Arc::new(Barrier::new(N));
    let mut handles = Vec::with_capacity(N);
    for i in 0..N {
        let store = store.clone();
        let sid = sid.clone();
        let barrier = barrier.clone();
        handles.push(tokio::spawn(async move {
            barrier.wait().await;
            store
                .insert_message_next_seq(msg(
                    &format!("cm-{i}"),
                    &sid,
                    0,
                    "user",
                    &format!("concurrent message {i}"),
                ))
                .await
                .expect("concurrent insert_message_next_seq")
        }));
    }
    let mut seqs = Vec::with_capacity(N);
    for handle in handles {
        seqs.push(handle.await.expect("join concurrent insert"));
    }
    seqs.sort_unstable();
    assert_eq!(
        seqs,
        (1..=N as i64).collect::<Vec<_>>(),
        "each concurrent insert must get a distinct seq 1..=N"
    );

    let rows = store.list_messages(&sid, 100, None).await.unwrap();
    assert_eq!(rows.len(), N);
    let row_seqs: Vec<i64> = rows.iter().map(|r| r.seq).collect();
    assert_eq!(row_seqs, (1..=N as i64).collect::<Vec<_>>());
    let ids: std::collections::HashSet<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    assert_eq!(
        ids.len(),
        N,
        "every concurrently inserted message persisted once"
    );
    // Only one message starts at seq 1 (the max+1 gap-lock race would produce
    // duplicate 1s or missing values above).
    assert_eq!(rows[0].seq, 1);
    assert_eq!(rows[N - 1].seq, N as i64);

    db.cleanup().await;
}

#[tokio::test]
async fn resequence_moves_dispatched_prompt_after_settled_timeline() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "resequence").await;

    // Turn 1: user prompt u1 (dispatched), then while it runs the user queues
    // prompt B (queued), then C (queued), then the assistant settles a1.
    let u1 = store
        .insert_message_next_seq(msg("u1", &sid, 0, "user", "first prompt"))
        .await
        .unwrap();
    assert_eq!(u1, 1);
    store
        .set_message_delivery_state(&sid, "u1", "dispatched")
        .await
        .unwrap();

    let queued_b = store
        .insert_message_next_seq(msg("cm-b", &sid, 0, "user", "queued B"))
        .await
        .unwrap();
    assert_eq!(queued_b, 2);
    store
        .enqueue_prompt(&sid, "cm-b", "cmd-b", "queued B", None, 10)
        .await
        .unwrap();
    let queued_c = store
        .insert_message_next_seq(msg("cm-c", &sid, 0, "user", "queued C"))
        .await
        .unwrap();
    assert_eq!(queued_c, 3);
    store
        .enqueue_prompt(&sid, "cm-c", "cmd-c", "queued C", None, 11)
        .await
        .unwrap();
    let a1 = store
        .insert_message_next_seq(msg("a1", &sid, 0, "assistant", "answer 1"))
        .await
        .unwrap();
    assert_eq!(a1, 4);

    // Before dispatch, the queued prompt sorts before the settled assistant
    // reply (the bug the re-sequence fixes).
    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(
        rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "cm-b", "cm-c", "a1"]
    );

    // Dispatch head B: queue row removed, then re-sequenced past a1, keeping C
    // behind B in FIFO order.
    assert!(store.delete_queued_prompt(&sid, "cm-b").await.unwrap());
    let new_b = store.resequence_queued_prompt(&sid, "cm-b").await.unwrap();
    assert_eq!(new_b, Some(5));

    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.id.as_str(), r.seq))
            .collect::<Vec<_>>(),
        vec![("u1", 1), ("a1", 4), ("cm-b", 5), ("cm-c", 6)],
        "dispatched prompt moves after settled assistant reply; remaining queued prompt follows it"
    );
    assert_eq!(
        search_seq(store, &sid, "cm-b").await.unwrap().0,
        5,
        "message_search.seq follows the re-sequenced row"
    );
    assert_eq!(search_seq(store, &sid, "cm-c").await.unwrap().0, 6);

    // Position order also moves with the dispatch: the dispatched prompt and
    // the remaining queued rows now sit after the settled assistant row, and
    // an after-cursor at the assistant row sees the dispatched prompt again.
    let a1_row = rows.iter().find(|r| r.id == "a1").unwrap();
    let b_row = rows.iter().find(|r| r.id == "cm-b").unwrap();
    assert!(b_row.created_at >= a1_row.created_at);
    let by_pos = store
        .list_messages_by_position(&sid, 10, None, None, None)
        .await
        .unwrap();
    assert_eq!(
        by_pos.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["u1", "a1", "cm-b", "cm-c"]
    );
    let after = store
        .list_messages_by_position(&sid, 10, None, Some((a1_row.created_at, a1_row.seq)), None)
        .await
        .unwrap();
    assert_eq!(
        after.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["cm-b", "cm-c"]
    );

    // Idempotent: calling again when already positioned changes nothing.
    assert_eq!(
        store.resequence_queued_prompt(&sid, "cm-b").await.unwrap(),
        Some(5)
    );
    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.id.as_str(), r.seq))
            .collect::<Vec<_>>(),
        vec![("u1", 1), ("a1", 4), ("cm-b", 5), ("cm-c", 6)]
    );

    // Unknown message row -> Ok(None); unknown session -> SessionNotFound.
    assert_eq!(
        store
            .resequence_queued_prompt(&sid, "missing")
            .await
            .unwrap(),
        None
    );
    let err = store
        .resequence_queued_prompt("missing-session", "cm-b")
        .await
        .unwrap_err();
    assert!(
        matches!(err, berry_store::StoreError::SessionNotFound(_)),
        "unknown session: {err:?}"
    );

    db.cleanup().await;
}

#[tokio::test]
async fn resequence_keeps_fifo_when_no_settled_rows_are_between() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "resequence-fifo").await;

    // Two queued prompts with no settled assistant rows in between: moving the
    // head to the tail must NOT reorder it after the still-queued second item.
    let a = store
        .insert_message_next_seq(msg("cm-a", &sid, 0, "user", "queued A"))
        .await
        .unwrap();
    assert_eq!(a, 1);
    store
        .enqueue_prompt(&sid, "cm-a", "cmd-a", "queued A", None, 10)
        .await
        .unwrap();
    let b = store
        .insert_message_next_seq(msg("cm-b", &sid, 0, "user", "queued B"))
        .await
        .unwrap();
    assert_eq!(b, 2);
    store
        .enqueue_prompt(&sid, "cm-b", "cmd-b", "queued B", None, 11)
        .await
        .unwrap();

    assert!(store.delete_queued_prompt(&sid, "cm-a").await.unwrap());
    let new_a = store.resequence_queued_prompt(&sid, "cm-a").await.unwrap();
    assert_eq!(new_a, Some(1), "already positioned head keeps seq 1");
    let rows = store.list_messages(&sid, 10, None).await.unwrap();
    assert_eq!(
        rows.iter()
            .map(|r| (r.id.as_str(), r.seq))
            .collect::<Vec<_>>(),
        vec![("cm-a", 1), ("cm-b", 2)]
    );

    db.cleanup().await;
}

#[tokio::test]
async fn list_messages_window_paginates_before_and_after_without_gaps() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "pagination").await;

    for i in 1..=6 {
        let seq = store
            .insert_message_next_seq(msg(&format!("m{i}"), &sid, 0, "user", &format!("msg {i}")))
            .await
            .unwrap();
        assert_eq!(seq, i);
    }

    // Backward (`before`, exclusive): newest tail first, then older pages.
    let page = store.list_messages(&sid, 2, None).await.unwrap();
    assert_eq!(ids_and_seqs(&page), vec![("m5", 5), ("m6", 6)]);
    let page = store.list_messages(&sid, 2, Some(5)).await.unwrap();
    assert_eq!(ids_and_seqs(&page), vec![("m3", 3), ("m4", 4)]);
    let page = store.list_messages(&sid, 2, Some(3)).await.unwrap();
    assert_eq!(ids_and_seqs(&page), vec![("m1", 1), ("m2", 2)]);
    assert!(
        store
            .list_messages(&sid, 2, Some(1))
            .await
            .unwrap()
            .is_empty()
    );

    // Forward (`after`, exclusive): earliest rows first for catch-up.
    let page = store.list_messages_after(&sid, 2, 0).await.unwrap();
    assert_eq!(ids_and_seqs(&page), vec![("m1", 1), ("m2", 2)]);
    let page = store.list_messages_after(&sid, 2, 2).await.unwrap();
    assert_eq!(ids_and_seqs(&page), vec![("m3", 3), ("m4", 4)]);
    let page = store.list_messages_after(&sid, 2, 4).await.unwrap();
    assert_eq!(ids_and_seqs(&page), vec![("m5", 5), ("m6", 6)]);
    assert!(
        store
            .list_messages_after(&sid, 2, 6)
            .await
            .unwrap()
            .is_empty()
    );

    // Both bounds: newest `limit` rows inside the open range (1, 6).
    let page = store
        .list_messages_window(&sid, 2, Some(6), Some(1))
        .await
        .unwrap();
    assert_eq!(ids_and_seqs(&page), vec![("m4", 4), ("m5", 5)]);
    assert!(
        store
            .list_messages_window(&sid, 2, Some(3), Some(3))
            .await
            .unwrap()
            .is_empty()
    );

    // Walk the whole timeline backward in pages of 2 and verify every row is
    // visited exactly once, in ascending order, with no holes or duplicates.
    let mut pages: Vec<Vec<(String, i64)>> = Vec::new();
    let mut cursor: Option<i64> = None;
    loop {
        let page = store.list_messages(&sid, 2, cursor).await.unwrap();
        if page.is_empty() {
            break;
        }
        cursor = Some(page[0].seq);
        pages.push(page.into_iter().map(|row| (row.id, row.seq)).collect());
    }
    // Pages arrive newest-first; each page is ascending, so reverse page order
    // (not the rows inside a page).
    let walked: Vec<(String, i64)> = pages.into_iter().rev().flatten().collect();
    assert_eq!(
        walked,
        (1..=6)
            .map(|i| (format!("m{i}"), i as i64))
            .collect::<Vec<_>>()
    );

    db.cleanup().await;
}

fn ids_and_seqs(rows: &[berry_store::MessageRow]) -> Vec<(&str, i64)> {
    rows.iter().map(|r| (r.id.as_str(), r.seq)).collect()
}

#[tokio::test]
async fn list_messages_by_position_orders_by_time_then_seq() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "position-pages").await;

    // Insertion (seq) order differs from timeline (created_at, seq) order:
    // m3 is inserted after m2 but sits between m1 and m2 by time.
    for (id, seq, created_at) in [
        ("m1", 1_i64, 100_i64),
        ("m2", 2, 300),
        ("m3", 3, 200),
        ("m4", 4, 400),
    ] {
        let mut row = msg(id, &sid, seq, "user", id);
        row.created_at = created_at;
        store.insert_message(row).await.unwrap();
    }

    let ids =
        |rows: Vec<berry_store::MessageRow>| rows.into_iter().map(|r| r.id).collect::<Vec<_>>();
    let by_pos = |rows: Vec<berry_store::MessageRow>| {
        rows.into_iter()
            .map(|r| (r.id, r.created_at, r.seq))
            .collect::<Vec<_>>()
    };

    assert_eq!(
        by_pos(
            store
                .list_messages_by_position(&sid, 2, None, None, None)
                .await
                .unwrap()
        ),
        vec![("m2".into(), 300, 2), ("m4".into(), 400, 4)]
    );
    assert_eq!(
        by_pos(
            store
                .list_messages_by_position(&sid, 10, Some((300, 2)), None, None)
                .await
                .unwrap()
        ),
        vec![("m1".into(), 100, 1), ("m3".into(), 200, 3),]
    );
    assert_eq!(
        by_pos(
            store
                .list_messages_by_position(&sid, 10, None, Some((100, 1)), None)
                .await
                .unwrap()
        ),
        vec![
            ("m3".into(), 200, 3),
            ("m2".into(), 300, 2),
            ("m4".into(), 400, 4),
        ]
    );
    // `until` is inclusive and bounds an `after` page.
    assert_eq!(
        ids(store
            .list_messages_by_position(&sid, 10, None, Some((100, 1)), Some((250, 0)))
            .await
            .unwrap()),
        vec!["m3".to_string()]
    );
    assert_eq!(
        store.message_head_position(&sid).await.unwrap(),
        Some((400, 4))
    );
    assert_eq!(store.message_head_position("missing").await.unwrap(), None);
}
