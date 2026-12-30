//! `last_user_message_at` — the old hub's `lastUserMessageAt`: the list's
//! ordering clock. Only a user-role message moves it, and only forward;
//! agent output, events, rewind and deletion leave it alone.

mod common;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel};
use berry_store::{NewMessage, NewSession, Store};
use common::TempDb;
use serde_json::json;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

async fn session(store: &Store, id: &str) -> berry_store::SessionRow {
    store
        .create_session(NewSession {
            id: Some(id.to_string()),
            machine_id: Some("m1".into()),
            ..Default::default()
        })
        .await
        .expect("create session")
}

fn message(id: &str, session_id: &str, role: &str, at: i64) -> NewMessage {
    NewMessage {
        id: id.to_string(),
        session_id: session_id.to_string(),
        seq: 0,
        local_id: None,
        role: Some(role.to_string()),
        content: json!({"type": "text", "text": id}),
        created_at: at,
    }
}

#[tokio::test]
async fn only_user_messages_move_the_clock_and_never_backwards() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let row = session(store, "s-clock").await;
    assert_eq!(row.last_user_message_at, None);
    // The DTO leaves the field out until there is a user message.
    let dto = serde_json::to_value(row.to_dto()).unwrap();
    assert!(dto.get("lastUserMessageAt").is_none());

    // Agent output never sets the ordering clock.
    store
        .insert_message_next_seq(message("a-1", "s-clock", "assistant", 100))
        .await
        .unwrap();
    store
        .insert_message(message("a-2", "s-clock", "assistant", 200))
        .await
        .unwrap();
    assert_eq!(
        store
            .get_session("s-clock")
            .await
            .unwrap()
            .unwrap()
            .last_user_message_at,
        None
    );

    // A user message sets it to its own timestamp.
    store
        .insert_message_next_seq(message("u-1", "s-clock", "user", 300))
        .await
        .unwrap();
    let row = store.get_session("s-clock").await.unwrap().unwrap();
    assert_eq!(row.last_user_message_at, Some(300));
    let dto = serde_json::to_value(row.to_dto()).unwrap();
    assert_eq!(dto["lastUserMessageAt"], 300);

    // An older user message (import replay, re-projection) never moves it back.
    store
        .insert_message_next_seq(message("u-2", "s-clock", "user", 250))
        .await
        .unwrap();
    assert_eq!(
        store
            .get_session("s-clock")
            .await
            .unwrap()
            .unwrap()
            .last_user_message_at,
        Some(300)
    );

    // A newer one moves it forward; the legacy explicit-seq insert path does too.
    store
        .insert_message(message("u-3", "s-clock", "user", 400))
        .await
        .unwrap();
    assert_eq!(
        store
            .get_session("s-clock")
            .await
            .unwrap()
            .unwrap()
            .last_user_message_at,
        Some(400)
    );

    // Events of a turn (and every other kind) do not touch it.
    for (i, payload) in [
        BerryEventPayload::TurnStarted {
            trigger: None,
            started_modes: None,
            model: None,
            attempt: None,
        },
        BerryEventPayload::SessionTitleChanged {
            title: "renamed".into(),

            previous_title: None,
            actor: None,
            reason: None,
            cleared: None,
            applied: None,
            locked: None,
            rename_id: None,
        },
    ]
    .into_iter()
    .enumerate()
    {
        store
            .append_event(
                "s-clock",
                BerryEvent::new(format!("evt-{i}"), "s-clock", Channel::State, payload),
            )
            .await
            .unwrap();
    }
    let row = store.get_session("s-clock").await.unwrap().unwrap();
    assert_eq!(row.last_user_message_at, Some(400));

    db.cleanup().await;
}

#[tokio::test]
async fn fork_carries_the_copied_users_clock_and_rewind_keeps_it() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    session(store, "s-src").await;
    store
        .insert_message(message("a-1", "s-src", "assistant", 100))
        .await
        .unwrap();
    store
        .insert_message(message("u-1", "s-src", "user", 500))
        .await
        .unwrap();
    store
        .insert_message(message("u-2", "s-src", "user", 700))
        .await
        .unwrap();
    store
        .insert_message(message("a-2", "s-src", "assistant", 900))
        .await
        .unwrap();

    // A fork copies the messages up to the last copied event's time.
    store
        .append_event(
            "s-src",
            BerryEvent::new(
                "evt-fork",
                "s-src",
                Channel::State,
                BerryEventPayload::SessionTitleChanged {
                    title: "src".into(),

                    previous_title: None,
                    actor: None,
                    reason: None,
                    cleared: None,
                    applied: None,
                    locked: None,
                    rename_id: None,
                },
            ),
        )
        .await
        .unwrap();
    let forked = store
        .fork_session("s-src", Some("s-fork".into()), None, Some("fork"))
        .await
        .unwrap();
    assert_eq!(forked.last_user_message_at, Some(700));

    let rewound = store.rewind_session("s-src", 0).await.unwrap();
    assert_eq!(rewound.last_user_message_at, Some(700));

    db.cleanup().await;
}
