//! berry-store durable prompt queue integration tests (MySQL).
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::QueuedPromptRow;
use common::TempDb;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

#[tokio::test]
async fn enqueue_is_fifo_and_idempotent_on_client_message_id() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let a = store
        .enqueue_prompt("sess-1", "cm-a", "cmd-a", "prompt A", Some("/work/a"), 1000)
        .await
        .unwrap();
    assert!(a.queue_id > 0);
    assert_eq!(a.session_id, "sess-1");
    assert_eq!(a.client_message_id, "cm-a");
    assert_eq!(a.command_id, "cmd-a");
    assert_eq!(a.prompt, "prompt A");
    assert_eq!(a.cwd.as_deref(), Some("/work/a"));
    assert_eq!(a.enqueued_at, 1000);

    let b = store
        .enqueue_prompt("sess-1", "cm-b", "cmd-b", "prompt B", None, 1001)
        .await
        .unwrap();
    let c = store
        .enqueue_prompt("sess-1", "cm-c", "cmd-c", "prompt C", None, 1002)
        .await
        .unwrap();
    assert!(a.queue_id < b.queue_id && b.queue_id < c.queue_id);

    // Re-posting the same clientMessageId returns the stored row unchanged.
    let again = store
        .enqueue_prompt(
            "sess-1",
            "cm-a",
            "cmd-other",
            "different prompt",
            Some("/elsewhere"),
            9999,
        )
        .await
        .unwrap();
    assert_eq!(again, a, "duplicate enqueue must return the existing row");
    assert_eq!(store.count_queued_prompts("sess-1").await.unwrap(), 3);

    let listed = store.list_queued_prompts("sess-1").await.unwrap();
    let ids: Vec<&str> = listed
        .iter()
        .map(|r| r.client_message_id.as_str())
        .collect();
    assert_eq!(ids, vec!["cm-a", "cm-b", "cm-c"], "FIFO by queue_id");
    assert_eq!(listed[0], a);
    assert_eq!(listed[1], b);
    assert_eq!(listed[2], c);

    let found = store.find_queued_prompt("sess-1", "cm-b").await.unwrap();
    assert_eq!(found, Some(b));
    assert_eq!(
        store.find_queued_prompt("sess-1", "cm-nope").await.unwrap(),
        None
    );

    db.cleanup().await;
}

#[tokio::test]
async fn pop_drains_fifo_peek_does_not_remove_and_delete_reports_removed() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let x = store
        .enqueue_prompt("sess-pop", "cm-x", "cmd-x", "prompt X", None, 1)
        .await
        .unwrap();
    let y = store
        .enqueue_prompt("sess-pop", "cm-y", "cmd-y", "prompt Y", None, 2)
        .await
        .unwrap();

    assert_eq!(
        store.peek_next_queued_prompt("sess-pop").await.unwrap(),
        Some(x.clone())
    );
    assert_eq!(
        store.count_queued_prompts("sess-pop").await.unwrap(),
        2,
        "peek must not remove the row"
    );

    assert_eq!(
        store.pop_next_queued_prompt("sess-pop").await.unwrap(),
        Some(x.clone())
    );
    assert_eq!(
        store.pop_next_queued_prompt("sess-pop").await.unwrap(),
        Some(y.clone())
    );
    assert_eq!(
        store.pop_next_queued_prompt("sess-pop").await.unwrap(),
        None
    );
    assert!(
        store
            .list_queued_prompts("sess-pop")
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.count_queued_prompts("sess-pop").await.unwrap(), 0);

    // Delete reports whether a row was actually removed.
    let z = store
        .enqueue_prompt("sess-pop", "cm-z", "cmd-z", "prompt Z", None, 3)
        .await
        .unwrap();
    assert_eq!(
        store.find_queued_prompt("sess-pop", "cm-z").await.unwrap(),
        Some(z)
    );
    assert!(
        store
            .delete_queued_prompt("sess-pop", "cm-z")
            .await
            .unwrap()
    );
    assert!(
        !store
            .delete_queued_prompt("sess-pop", "cm-z")
            .await
            .unwrap()
    );
    assert_eq!(
        store.find_queued_prompt("sess-pop", "cm-z").await.unwrap(),
        None
    );

    db.cleanup().await;
}

#[tokio::test]
async fn queues_are_isolated_per_session() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let one = store
        .enqueue_prompt("sess-one", "cm-same", "cmd-one", "prompt one", None, 10)
        .await
        .unwrap();
    let two = store
        .enqueue_prompt("sess-two", "cm-same", "cmd-two", "prompt two", None, 20)
        .await
        .unwrap();
    assert_ne!(one.queue_id, two.queue_id);

    assert_eq!(
        store.list_queued_prompts("sess-one").await.unwrap(),
        vec![one.clone()]
    );
    assert_eq!(
        store.list_queued_prompts("sess-two").await.unwrap(),
        vec![two.clone()]
    );

    assert!(
        store
            .delete_queued_prompt("sess-one", "cm-same")
            .await
            .unwrap()
    );
    assert!(
        store
            .list_queued_prompts("sess-one")
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        store.list_queued_prompts("sess-two").await.unwrap(),
        vec![two.clone()]
    );
    assert_eq!(
        store.pop_next_queued_prompt("sess-two").await.unwrap(),
        Some(two.clone())
    );
    assert_eq!(
        store
            .find_queued_prompt("sess-one", "cm-same")
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        store
            .find_queued_prompt("sess-two", "cm-same")
            .await
            .unwrap(),
        None
    );

    db.cleanup().await;
}

#[tokio::test]
async fn concurrent_pops_never_return_the_same_row() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    store
        .enqueue_prompt("sess-race", "cm-a", "cmd-a", "prompt A", None, 1)
        .await
        .unwrap();
    store
        .enqueue_prompt("sess-race", "cm-b", "cmd-b", "prompt B", None, 2)
        .await
        .unwrap();

    let s1 = store.clone();
    let s2 = store.clone();
    let (r1, r2) = tokio::join!(
        s1.pop_next_queued_prompt("sess-race"),
        s2.pop_next_queued_prompt("sess-race"),
    );
    let mut ids = vec![
        r1.unwrap().expect("first pop has a row").client_message_id,
        r2.unwrap().expect("second pop has a row").client_message_id,
    ];
    ids.sort();
    assert_eq!(ids, vec!["cm-a", "cm-b"], "pops split the two rows");
    assert!(
        store
            .list_queued_prompts("sess-race")
            .await
            .unwrap()
            .is_empty()
    );

    // With a single row, exactly one concurrent pop wins and the other sees empty.
    let c = store
        .enqueue_prompt("sess-race", "cm-c", "cmd-c", "prompt C", None, 3)
        .await
        .unwrap();
    let s1 = store.clone();
    let s2 = store.clone();
    let (r1, r2) = tokio::join!(
        s1.pop_next_queued_prompt("sess-race"),
        s2.pop_next_queued_prompt("sess-race"),
    );
    let got: Vec<QueuedPromptRow> = [r1.unwrap(), r2.unwrap()].into_iter().flatten().collect();
    assert_eq!(
        got,
        vec![c],
        "exactly one of the concurrent pops gets the row"
    );
    assert_eq!(store.count_queued_prompts("sess-race").await.unwrap(), 0);
    db.cleanup().await;
}

#[tokio::test]
async fn restore_queued_prompt_keeps_original_position() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;

    let a = store
        .enqueue_prompt("sess-restore", "cm-a", "cmd-a", "prompt A", None, 1)
        .await
        .unwrap();
    let _b = store
        .enqueue_prompt("sess-restore", "cm-b", "cmd-b", "prompt B", None, 2)
        .await
        .unwrap();
    let c = store
        .enqueue_prompt("sess-restore", "cm-c", "cmd-c", "prompt C", None, 3)
        .await
        .unwrap();

    // Pop the head, fail to dispatch, restore it: it's the head again.
    let popped = store
        .pop_next_queued_prompt("sess-restore")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(popped, a);
    store.restore_queued_prompt(&popped).await.unwrap();
    let listed = store.list_queued_prompts("sess-restore").await.unwrap();
    let ids: Vec<&str> = listed
        .iter()
        .map(|r| r.client_message_id.as_str())
        .collect();
    assert_eq!(ids, vec!["cm-a", "cm-b", "cm-c"]);
    assert_eq!(
        store.pop_next_queued_prompt("sess-restore").await.unwrap(),
        Some(a)
    );

    // Restoring a row that is still queued is a no-op.
    store.restore_queued_prompt(&c).await.unwrap();
    assert_eq!(
        store.count_queued_prompts("sess-restore").await.unwrap(),
        2,
        "restore of an existing row must not duplicate it"
    );

    db.cleanup().await;
}
