//! What became of a prompt row (C-04 on the Rust hub).
//!
//! The delivery facts an import brings over (`invoked_at`, the old hub's own
//! `delivery_state`), the note that the agent took a prompt, the per-id
//! lookup a page uses to settle a message it still holds, and the sweep that
//! says a prompt with no queue row is `lost`.
//!
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::{NewMessage, NewSession, Store};
use common::TempDb;
use serde_json::json;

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

fn row(id: &str, session_id: &str, seq: i64, role: &str, text: &str) -> NewMessage {
    NewMessage {
        id: id.to_string(),
        session_id: session_id.to_string(),
        seq,
        local_id: Some(id.to_string()),
        role: Some(role.to_string()),
        content: json!({ "type": "text", "text": text }),
        created_at: 1_700_000_000_000 + seq,
    }
}

#[tokio::test]
async fn an_imported_prompt_keeps_when_the_agent_took_it_and_how_far_it_got() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "imported-delivery").await;

    // The old hub's row: taken at 200, and it says so itself.
    store
        .insert_message_with_delivery(
            row("cm-taken", &sid, 1, "user", "run this"),
            Some(200),
            Some("invoked"),
        )
        .await
        .unwrap();
    let taken = store.get_message(&sid, "cm-taken").await.unwrap().unwrap();
    assert_eq!(taken.invoked_at, Some(200));
    assert_eq!(taken.delivery_state, "invoked");

    // The old hub's row that never went anywhere says only `queued`.
    store
        .insert_message_with_delivery(
            row("cm-waiting", &sid, 2, "user", "and this"),
            None,
            Some("queued"),
        )
        .await
        .unwrap();
    let waiting = store
        .get_message(&sid, "cm-waiting")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(waiting.invoked_at, None);
    assert_eq!(waiting.delivery_state, "queued");

    // A row the hub projects itself (no facts to carry).
    store
        .insert_message(row("a-1", &sid, 3, "assistant", "done"))
        .await
        .unwrap();
    let own = store.get_message(&sid, "a-1").await.unwrap().unwrap();
    assert_eq!(own.invoked_at, None);
    assert_eq!(own.delivery_state, "queued");

    // Bringing the rows up to date with nothing new to say leaves the facts
    // alone, while the row's place and content follow the old hub.
    let mut again = row("cm-taken", &sid, 9, "user", "run this (edited)");
    again.local_id = None;
    store
        .insert_message_with_delivery(again, None, None)
        .await
        .unwrap();
    let taken = store.get_message(&sid, "cm-taken").await.unwrap().unwrap();
    assert_eq!(taken.seq, 9);
    assert_eq!(taken.local_id, None);
    assert_eq!(taken.invoked_at, Some(200));
    assert_eq!(taken.delivery_state, "invoked");
    let body: serde_json::Value = serde_json::from_str(
        &sqlx::query_scalar::<_, String>(
            "SELECT content FROM messages WHERE session_id = ? AND id = ?",
        )
        .bind(&sid)
        .bind("cm-taken")
        .fetch_one(store.pool())
        .await
        .unwrap(),
    )
    .unwrap();
    assert_eq!(body["text"], "run this (edited)");

    // A fact that arrives later is written; one already there is not undone.
    store
        .insert_message_with_delivery(
            row("cm-waiting", &sid, 2, "user", "and this"),
            Some(300),
            Some("lost"),
        )
        .await
        .unwrap();
    let waiting = store
        .get_message(&sid, "cm-waiting")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(waiting.invoked_at, Some(300));
    assert_eq!(waiting.delivery_state, "lost");
    store
        .insert_message_with_delivery(row("cm-waiting", &sid, 2, "user", "and this"), None, None)
        .await
        .unwrap();
    let waiting = store
        .get_message(&sid, "cm-waiting")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(waiting.invoked_at, Some(300));
    assert_eq!(waiting.delivery_state, "lost");
    db.cleanup().await;
}

#[tokio::test]
async fn taking_a_prompt_is_noted_once() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "noted-once").await;
    store
        .insert_message(row("cm-1", &sid, 1, "user", "hello"))
        .await
        .unwrap();

    assert!(store.mark_message_invoked(&sid, "cm-1", 500).await.unwrap());
    assert_eq!(
        store
            .get_message(&sid, "cm-1")
            .await
            .unwrap()
            .unwrap()
            .invoked_at,
        Some(500)
    );

    // A replayed `turn.started` never moves the row's place.
    assert!(!store.mark_message_invoked(&sid, "cm-1", 900).await.unwrap());
    assert_eq!(
        store
            .get_message(&sid, "cm-1")
            .await
            .unwrap()
            .unwrap()
            .invoked_at,
        Some(500)
    );

    // Nothing to note it on.
    assert!(
        !store
            .mark_message_invoked(&sid, "cm-nope", 500)
            .await
            .unwrap()
    );
    assert!(
        !store
            .mark_message_invoked("sess-nope", "cm-1", 500)
            .await
            .unwrap()
    );
    db.cleanup().await;
}

#[tokio::test]
async fn message_states_are_looked_up_by_client_id() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "states").await;
    store
        .insert_message_with_delivery(row("cm-1", &sid, 1, "user", "one"), Some(11), None)
        .await
        .unwrap();
    store
        .insert_message_with_delivery(row("cm-2", &sid, 2, "user", "two"), None, Some("lost"))
        .await
        .unwrap();
    // A row with no client id of its own is found by its row id.
    let mut unnamed = row("msg-3", &sid, 3, "user", "three");
    unnamed.local_id = None;
    store
        .insert_message_with_delivery(unnamed, None, Some("dispatched"))
        .await
        .unwrap();

    let states = store
        .list_message_states(
            &sid,
            &[
                "cm-2".to_string(),
                "cm-nope".to_string(),
                "cm-1".to_string(),
                "msg-3".to_string(),
            ],
        )
        .await
        .unwrap();
    let mut sorted = states;
    sorted.sort_by(|a, b| a.local_id.cmp(&b.local_id));
    assert_eq!(
        sorted,
        vec![
            berry_store::MessageStateRow {
                local_id: "cm-1".into(),
                created_at: 1_700_000_000_000 + 1,
                invoked_at: Some(11),
                delivery_state: "queued".into(),
            },
            berry_store::MessageStateRow {
                local_id: "cm-2".into(),
                created_at: 1_700_000_000_000 + 2,
                invoked_at: None,
                delivery_state: "lost".into(),
            },
            berry_store::MessageStateRow {
                local_id: "msg-3".into(),
                created_at: 1_700_000_000_000 + 3,
                invoked_at: None,
                delivery_state: "dispatched".into(),
            },
        ]
    );

    // Another session's rows are not this session's business.
    let other = make_session(store, "states-other").await;
    assert!(
        store
            .list_message_states(&other, &["cm-1".to_string()])
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .list_message_states(&sid, &[])
            .await
            .unwrap()
            .is_empty()
    );
}

async fn state_of(store: &Store, session_id: &str, message_id: &str) -> String {
    store
        .get_message(session_id, message_id)
        .await
        .unwrap()
        .unwrap()
        .delivery_state
}

#[tokio::test]
async fn a_prompt_no_queue_row_is_left_for_is_lost() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let sid = make_session(store, "leftover").await;
    let mut assistant = row("a-1", &sid, 1, "assistant", "done");
    assistant.local_id = None;
    for (id, seq) in [
        ("cm-taken", 2),
        ("cm-queued", 3),
        ("cm-left", 4),
        ("cm-sent", 5),
    ] {
        store
            .insert_message(row(id, &sid, seq, "user", id))
            .await
            .unwrap();
    }
    store.insert_message(assistant).await.unwrap();
    store
        .mark_message_invoked(&sid, "cm-taken", 100)
        .await
        .unwrap();
    store
        .enqueue_prompt(&sid, "cm-queued", "cmd-1", "prompt", None, 1_000)
        .await
        .unwrap();
    store
        .set_message_delivery_state(&sid, "cm-sent", "dispatched")
        .await
        .unwrap();

    // Only the user prompt that reads `queued` and has no queue row.
    assert_eq!(store.mark_orphaned_queued_messages().await.unwrap(), 1);
    for (id, expected) in [
        ("cm-left", "lost"),
        ("cm-queued", "queued"),
        ("cm-taken", "queued"),
        ("cm-sent", "dispatched"),
        ("a-1", "queued"),
    ] {
        assert_eq!(state_of(store, &sid, id).await, expected, "{id}");
    }

    // Nothing left to say it of.
    assert_eq!(store.mark_orphaned_queued_messages().await.unwrap(), 0);
    db.cleanup().await;
}
