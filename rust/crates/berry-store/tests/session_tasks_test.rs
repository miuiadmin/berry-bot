//! berry-store session tasks (C-06, H-14): the compare-and-set steps the
//! scheduler stands on, and the run rows' retention (MySQL).
//! Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_store::{
    KIND_QUEUE, KIND_REPEAT, NewSessionTask, NewSessionTaskRun, STATE_ACTIVE, STATE_PAUSED,
};
use common::TempDb;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn new_task(id: &str, session_id: &str, kind: &str, items: &[&str], next: i64) -> NewSessionTask {
    NewSessionTask {
        id: id.into(),
        namespace: "default".into(),
        session_id: session_id.into(),
        kind: kind.into(),
        items: items.iter().map(|item| (*item).to_string()).collect(),
        interval_ms: 60_000,
        max_runs: None,
        start_at: Some(1_000),
        next_run_at: Some(next),
        client_local_id: None,
        created_at: 1_000,
    }
}

fn new_run(id: &str, task: &str, local_id: Option<&str>, recorded_at: i64) -> NewSessionTaskRun {
    NewSessionTaskRun {
        id: id.into(),
        session_id: "sess-1".into(),
        task_id: task.into(),
        task_kind: KIND_REPEAT.into(),
        run_number: local_id.map(|_| 1),
        local_id: local_id.map(str::to_string),
        outcome: "sent",
        scheduled_for: None,
        recorded_at,
        detail: None,
        preview: None,
    }
}

#[tokio::test]
async fn a_prompt_is_counted_once_and_settled_by_its_own_id() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .insert_session_task(&new_task("t1", "sess-1", KIND_REPEAT, &["loop"], 1_000))
        .await
        .unwrap();

    // Due tasks come earliest first; a task with nothing scheduled waits.
    store
        .insert_session_task(&new_task("t2", "sess-1", KIND_REPEAT, &["later"], 2_000))
        .await
        .unwrap();
    let due = store.list_runnable_session_tasks(1_500).await.unwrap();
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].id, "t1");
    let due = store.list_runnable_session_tasks(3_000).await.unwrap();
    let ids: Vec<&str> = due.iter().map(|task| task.id.as_str()).collect();
    assert_eq!(ids, vec!["t1", "t2"]);

    // Sending marks the prompt; a second mark with nothing expected does not
    // count again.
    assert!(
        store
            .mark_session_task_sent(
                "t1",
                None,
                1,
                "berry-task:t1:1",
                "sess-1",
                Some(61_000),
                1_500
            )
            .await
            .unwrap()
    );
    assert!(
        !store
            .mark_session_task_sent(
                "t1",
                None,
                1,
                "berry-task:t1:1",
                "sess-1",
                Some(61_000),
                1_501
            )
            .await
            .unwrap()
    );
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert_eq!(task.run_count, 1);
    assert_eq!(task.pending_local_id.as_deref(), Some("berry-task:t1:1"));
    assert_eq!(task.next_run_at, Some(61_000));

    // A task with a prompt out is looked at whatever its schedule says.
    let waiting = store.list_runnable_session_tasks(0).await.unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].id, "t1");

    // Settling is by the prompt's own id.
    assert!(
        !store
            .settle_session_task_prompt("t1", "berry-task:t1:9", None, None, 2_000)
            .await
            .unwrap()
    );
    assert!(
        store
            .settle_session_task_prompt("t1", "berry-task:t1:1", Some(2_000), Some(121_000), 2_000)
            .await
            .unwrap()
    );
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert!(task.pending_local_id.is_none());
    assert_eq!(task.last_consumed_at, Some(2_000));
    assert_eq!(task.next_run_at, Some(121_000));
    db.cleanup().await;
}

#[tokio::test]
async fn taking_a_prompt_back_uncounts_it_and_a_skipped_slot_moves_once() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .insert_session_task(&new_task("t1", "sess-1", KIND_REPEAT, &["loop"], 1_000))
        .await
        .unwrap();
    store
        .mark_session_task_sent(
            "t1",
            None,
            1,
            "berry-task:t1:1",
            "sess-1",
            Some(61_000),
            1_000,
        )
        .await
        .unwrap();
    // Taken back: the run is not counted, so it is sent again.
    assert!(
        store
            .unsent_session_task_prompt("t1", "berry-task:t1:1", Some(1_000), 2_000)
            .await
            .unwrap()
    );
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert_eq!(task.run_count, 0);
    assert!(task.pending_local_id.is_none());
    assert_eq!(task.next_run_at, Some(1_000));

    // A passing slot moves the schedule only off the slot that passed.
    assert!(
        !store
            .skip_session_task_slot("t1", 999, 61_000, 3_000)
            .await
            .unwrap()
    );
    assert!(
        store
            .skip_session_task_slot("t1", 1_000, 61_000, 3_000)
            .await
            .unwrap()
    );
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert_eq!(task.next_run_at, Some(61_000));

    // Pausing forgets what held it; an error kept for a person pauses it.
    store
        .set_session_task_waiting("t1", "machine_offline", None, Some(9_000), 3_000)
        .await
        .unwrap();
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert_eq!(task.last_error.as_deref(), Some("machine_offline"));
    assert_eq!(task.deadline_at, Some(9_000));
    assert!(
        store
            .set_session_task_state("t1", STATE_PAUSED, None, 4_000)
            .await
            .unwrap()
    );
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert_eq!(task.state, STATE_PAUSED);
    assert!(task.next_run_at.is_none());
    assert!(task.last_error.is_none());
    assert!(task.deadline_at.is_none());
    store
        .pause_session_task_with_error("t1", "session_archived", 5_000)
        .await
        .unwrap();
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert_eq!(task.state, STATE_PAUSED);
    assert_eq!(task.last_error.as_deref(), Some("session_archived"));

    // An edit reanchors, and can lift a run limit.
    store
        .set_session_task_state("t1", STATE_ACTIVE, Some(1_000), 6_000)
        .await
        .unwrap();
    store
        .update_session_task(
            "t1",
            Some(&["again".to_string()]),
            Some(120_000),
            Some(None),
            Some(Some(126_000)),
            6_000,
        )
        .await
        .unwrap();
    let task = store.get_session_task("t1").await.unwrap().unwrap();
    assert_eq!(task.items, vec!["again".to_string()]);
    assert_eq!(task.interval_ms, Some(120_000));
    assert!(task.max_runs.is_none());
    assert_eq!(task.next_run_at, Some(126_000));
    db.cleanup().await;
}

#[tokio::test]
async fn run_rows_keep_their_newest_per_prompt_and_are_pruned() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let now = 1_700_000_000_000;
    // A sent row, then a refusal row without a run number (NULL is allowed).
    store
        .insert_session_task_run(&new_run("r1", "t1", Some("berry-task:t1:1"), now))
        .await
        .unwrap();
    store
        .insert_session_task_run(&new_run("r2", "t1", None, now + 1))
        .await
        .unwrap();
    // The same id is not written twice.
    store
        .insert_session_task_run(&new_run("r1", "t1", Some("berry-task:t1:1"), now + 2))
        .await
        .unwrap();
    assert_eq!(
        store
            .list_session_task_runs("sess-1", 50)
            .await
            .unwrap()
            .len(),
        2
    );
    let latest = store
        .latest_session_task_run("t1", "berry-task:t1:1")
        .await
        .unwrap()
        .expect("the prompt's row");
    assert_eq!(latest.id, "r1");
    assert!(
        store
            .latest_session_task_run("t1", "berry-task:t1:7")
            .await
            .unwrap()
            .is_none()
    );

    assert!(
        store
            .set_session_task_run_outcome("r1", "taken", Some(now + 5), None)
            .await
            .unwrap()
    );
    let runs = store.list_session_task_runs("sess-1", 50).await.unwrap();
    assert_eq!(
        runs.iter().find(|run| run.id == "r1").unwrap().outcome,
        "taken"
    );

    // Two prompts of a queue task, a summary, and what the session amounts to.
    let mut queue = new_task("t2", "sess-1", KIND_QUEUE, &["a", "b"], now);
    queue.max_runs = Some(5);
    store.insert_session_task(&queue).await.unwrap();
    let task = store.get_session_task("t2").await.unwrap().unwrap();
    assert_eq!(task.item_for_run(2), Some("b"));
    assert!(task.item_for_run(3).is_none());
    assert!(!task.exhausted());

    // A scheduled send keeps the client id it was made under, and is no
    // task of the session's summary — it is a message waiting for its time.
    let mut scheduled = new_task("t3", "sess-1", KIND_REPEAT, &["later"], now + 60_000);
    scheduled.max_runs = Some(1);
    scheduled.client_local_id = Some("web-1".into());
    store.insert_session_task(&scheduled).await.unwrap();
    assert_eq!(
        store
            .get_session_task("t3")
            .await
            .unwrap()
            .unwrap()
            .client_local_id,
        Some("web-1".into())
    );

    let summaries = store.session_task_summaries().await.unwrap();
    let summary = summaries.iter().find(|s| s.session_id == "sess-1").unwrap();
    assert_eq!(summary.active_count, 1);
    assert_eq!(summary.next_run_at, Some(now));

    // Retention: rows older than 30 days go, and so do the oldest past 500
    // per session.
    assert_eq!(store.prune_session_task_runs(500, now).await.unwrap(), 0);
    assert_eq!(
        store
            .prune_session_task_runs(500, now + 31 * 86_400_000)
            .await
            .unwrap(),
        2
    );
    for index in 0..503 {
        store
            .insert_session_task_run(&new_run(
                &format!("bulk-{index}"),
                "t2",
                Some(&format!("berry-task:t2:{index}")),
                now,
            ))
            .await
            .unwrap();
    }
    let deleted = store.prune_session_task_runs(500, now).await.unwrap();
    assert_eq!(deleted, 3);
    assert_eq!(
        store
            .list_session_task_runs("sess-1", 600)
            .await
            .unwrap()
            .len(),
        500
    );
    db.cleanup().await;
}

#[tokio::test]
async fn a_run_number_the_session_already_holds_is_skipped_and_an_unscheduled_task_is_due() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    // A prompt the old hub sent under the id run 1 would take, brought over
    // by the import under another message id.
    sqlx::query(
        "INSERT INTO messages (session_id, id, seq, local_id, role, content, created_at) \
         VALUES ('sess-9', 'legacy-1', 1, 'berry-task:t9:1', 'user', '[]', 1)",
    )
    .execute(store.pool())
    .await
    .unwrap();
    assert!(
        store
            .message_local_id_held_by_another("sess-9", "berry-task:t9:1")
            .await
            .unwrap()
    );
    assert!(
        !store
            .message_local_id_held_by_another("sess-9", "berry-task:t9:2")
            .await
            .unwrap()
    );
    // The task's own prompt under an id — sent, taken back — is not in the way.
    sqlx::query(
        "INSERT INTO messages (session_id, id, seq, local_id, role, content, created_at) \
         VALUES ('sess-9', 'berry-task:t9:2', 2, 'berry-task:t9:2', 'user', '[]', 2)",
    )
    .execute(store.pool())
    .await
    .unwrap();
    assert!(
        !store
            .message_local_id_held_by_another("sess-9", "berry-task:t9:2")
            .await
            .unwrap()
    );

    // The count becomes the run number it was sent under, outright.
    store
        .insert_session_task(&new_task("t9", "sess-9", KIND_REPEAT, &["loop"], 1_000))
        .await
        .unwrap();
    assert!(
        store
            .mark_session_task_sent(
                "t9",
                None,
                2,
                "berry-task:t9:2",
                "sess-9",
                Some(61_000),
                1_000
            )
            .await
            .unwrap()
    );
    let task = store.get_session_task("t9").await.unwrap().unwrap();
    assert_eq!(task.run_count, 2);

    // An active task with neither a schedule nor a prompt out is found.
    assert!(
        store
            .list_unscheduled_session_tasks()
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .settle_session_task_prompt("t9", "berry-task:t9:2", Some(2_000), None, 2_000)
            .await
            .unwrap()
    );
    let unscheduled = store.list_unscheduled_session_tasks().await.unwrap();
    assert_eq!(unscheduled.len(), 1);
    assert_eq!(unscheduled[0].id, "t9");
    // A paused one is not, nor is one with a prompt out.
    store
        .set_session_task_state("t9", STATE_PAUSED, None, 3_000)
        .await
        .unwrap();
    assert!(
        store
            .list_unscheduled_session_tasks()
            .await
            .unwrap()
            .is_empty()
    );
    db.cleanup().await;
}
