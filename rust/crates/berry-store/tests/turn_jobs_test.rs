//! W1-03 durable turn_jobs ledger (MySQL). Skipped when BERRY_TEST_MYSQL_URL is unset.

mod common;

use berry_protocol::{
    BlockedBy, TurnJob, TurnJobAction, TurnJobClass, TurnJobCommand, TurnJobOutcome, TurnJobState,
};
use berry_store::StoreError;
use common::TempDb;

const SKIP: &str = "skip: BERRY_TEST_MYSQL_URL not set";

fn queued_job(job_id: &str, session_id: &str, prompt_id: &str) -> TurnJob {
    TurnJob::queued(
        job_id,
        session_id,
        Some(prompt_id.to_string()),
        TurnJobClass::Interactive,
        1_000,
        BlockedBy::MachineCapacity,
    )
}

fn command(job: &TurnJob, lease_id: Option<&str>, action: TurnJobAction) -> TurnJobCommand {
    TurnJobCommand {
        job_id: job.job_id.clone(),
        expected_revision: job.revision,
        expected_attempt: job.attempt,
        lease_id: lease_id.map(str::to_string),
        action,
    }
}

fn offer(job: &TurnJob, lease_id: &str, turn_id: &str) -> TurnJobCommand {
    command(
        job,
        None,
        TurnJobAction::Offer {
            lease_id: lease_id.to_string(),
            turn_id: turn_id.to_string(),
            lease_ttl_ms: 10_000,
            conn_id: None,
        },
    )
}

#[tokio::test]
async fn insert_get_and_list_roundtrip() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let job = queued_job("job_1", "sess_1", "msg_1");
    let inserted = store.insert_turn_job(&job, 1_000).await.expect("insert");
    assert_eq!(inserted, job);
    let loaded = store
        .get_turn_job("job_1")
        .await
        .expect("get")
        .expect("row");
    assert_eq!(loaded, job);
    assert_eq!(
        loaded.state,
        TurnJobState::Queued {
            blocked_by: BlockedBy::MachineCapacity
        }
    );
    assert_eq!(
        store.list_turn_jobs_for_session("sess_1").await.unwrap(),
        vec![job]
    );
    assert!(store.get_turn_job("job_missing").await.unwrap().is_none());
    db.cleanup().await;
}

#[tokio::test]
async fn every_accepted_transition_is_fenced_and_persisted() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let job = queued_job("job_1", "sess_1", "msg_1");
    store.insert_turn_job(&job, 1_000).await.unwrap();

    let offered = store
        .apply_turn_job_command("job_1", &offer(&job, "lease_1", "turn_1"), 1_100)
        .await
        .unwrap();
    assert!(offered.accepted);
    assert_eq!(offered.job.revision, 1);
    assert_eq!(offered.job.attempt, 1);
    assert_eq!(offered.job.turn_id.as_deref(), Some("turn_1"));
    assert_eq!(
        store.get_turn_job("job_1").await.unwrap().unwrap().state,
        TurnJobState::Leased {
            lease_id: "lease_1".into(),
            conn_id: None,
            leased_at_ms: 1_100,
            lease_expires_at_ms: 11_100
        }
    );

    let accepted = store
        .apply_turn_job_command(
            "job_1",
            &command(&offered.job, Some("lease_1"), TurnJobAction::Accept),
            1_200,
        )
        .await
        .unwrap();
    assert!(accepted.accepted);
    assert_eq!(accepted.job.revision, 2);

    let started = store
        .apply_turn_job_command(
            "job_1",
            &command(&accepted.job, Some("lease_1"), TurnJobAction::Start),
            1_300,
        )
        .await
        .unwrap();
    assert!(started.accepted);
    assert_eq!(started.job.revision, 3);

    let progressed = store
        .apply_turn_job_command(
            "job_1",
            &command(&started.job, Some("lease_1"), TurnJobAction::Progress),
            1_400,
        )
        .await
        .unwrap();
    assert!(progressed.accepted);
    assert_eq!(
        progressed.job.revision, 3,
        "progress does not bump revision"
    );
    let stored = store.get_turn_job("job_1").await.unwrap().unwrap();
    assert_eq!(
        stored.state,
        TurnJobState::Running {
            lease_id: "lease_1".into(),
            conn_id: None,
            started_at_ms: 1_300,
            last_progress_at_ms: Some(1_400),
            lease_expires_at_ms: 11_100
        }
    );

    let ended = store
        .apply_turn_job_command(
            "job_1",
            &command(
                &progressed.job,
                Some("lease_1"),
                TurnJobAction::End {
                    outcome: TurnJobOutcome::Completed,
                    error_code: None,
                },
            ),
            1_500,
        )
        .await
        .unwrap();
    assert!(ended.accepted);
    assert_eq!(ended.job.revision, 4);
    let stored = store.get_turn_job("job_1").await.unwrap().unwrap();
    assert_eq!(
        stored.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Completed,
            ended_at_ms: 1_500,
            started_at_ms: Some(1_300),
            error_code: None
        }
    );
    db.cleanup().await;
}

#[tokio::test]
async fn lease_connection_and_expiry_survive_accept_start_and_renew() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let job = queued_job("job_lease", "sess_lease", "msg_lease");
    store.insert_turn_job(&job, 1_000).await.unwrap();
    let offered = store
        .apply_turn_job_command(
            "job_lease",
            &command(
                &job,
                None,
                TurnJobAction::Offer {
                    lease_id: "lease_1".into(),
                    turn_id: "turn_1".into(),
                    lease_ttl_ms: 10_000,
                    conn_id: Some(7),
                },
            ),
            1_100,
        )
        .await
        .unwrap();
    assert!(offered.accepted);
    let accepted = store
        .apply_turn_job_command(
            "job_lease",
            &command(&offered.job, Some("lease_1"), TurnJobAction::Accept),
            1_200,
        )
        .await
        .unwrap();
    assert!(accepted.accepted);
    let stored = store.get_turn_job("job_lease").await.unwrap().unwrap();
    assert_eq!(
        stored.state,
        TurnJobState::Accepted {
            lease_id: "lease_1".into(),
            conn_id: Some(7),
            accepted_at_ms: 1_200,
            lease_expires_at_ms: 11_100,
        }
    );
    let renewed = store
        .apply_turn_job_command(
            "job_lease",
            &command(
                &stored,
                Some("lease_1"),
                TurnJobAction::Renew {
                    lease_ttl_ms: 20_000,
                    conn_id: Some(8),
                },
            ),
            2_000,
        )
        .await
        .unwrap();
    assert!(renewed.accepted);
    assert_eq!(
        renewed.job.revision, stored.revision,
        "renew keeps revision"
    );
    let started = store
        .apply_turn_job_command(
            "job_lease",
            &command(&renewed.job, Some("lease_1"), TurnJobAction::Start),
            2_100,
        )
        .await
        .unwrap();
    assert!(started.accepted);
    let stored = store.get_turn_job("job_lease").await.unwrap().unwrap();
    assert_eq!(
        stored.state,
        TurnJobState::Running {
            lease_id: "lease_1".into(),
            conn_id: Some(8),
            started_at_ms: 2_100,
            last_progress_at_ms: None,
            lease_expires_at_ms: 22_000,
        }
    );
    db.cleanup().await;
}

#[tokio::test]
async fn stale_fence_is_rejected_and_leaves_the_row_untouched() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let job = queued_job("job_1", "sess_1", "msg_1");
    store.insert_turn_job(&job, 1_000).await.unwrap();
    let leased = store
        .apply_turn_job_command("job_1", &offer(&job, "lease_1", "turn_1"), 1_100)
        .await
        .unwrap()
        .job;
    let before = store.get_turn_job("job_1").await.unwrap().unwrap();

    let stale = store
        .apply_turn_job_command(
            "job_1",
            &command(&leased, Some("lease_other"), TurnJobAction::Start),
            1_200,
        )
        .await
        .unwrap();
    assert!(!stale.accepted);
    assert!(stale.effects.is_empty());
    assert_eq!(stale.job, before);
    assert_eq!(store.get_turn_job("job_1").await.unwrap().unwrap(), before);
    db.cleanup().await;
}

#[tokio::test]
async fn one_in_flight_job_per_session_is_a_database_invariant() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let first = queued_job("job_1", "sess_1", "msg_1");
    let second = queued_job("job_2", "sess_1", "msg_2");
    store.insert_turn_job(&first, 1_000).await.unwrap();
    store.insert_turn_job(&second, 1_001).await.unwrap();

    let leased = store
        .apply_turn_job_command("job_1", &offer(&first, "lease_1", "turn_1"), 1_100)
        .await
        .unwrap();
    assert!(leased.accepted);

    // A queued job of the same session is allowed ...
    assert_eq!(
        store.get_turn_job("job_2").await.unwrap().unwrap().state,
        TurnJobState::Queued {
            blocked_by: BlockedBy::MachineCapacity
        }
    );
    // ... but offering it while job_1 is in flight violates the generated
    // unique key; the transition is rolled back and job_2 stays queued.
    let rejected = store
        .apply_turn_job_command("job_2", &offer(&second, "lease_2", "turn_2"), 1_200)
        .await;
    assert!(matches!(rejected, Err(StoreError::Conflict(_))));
    let after = store.get_turn_job("job_2").await.unwrap().unwrap();
    assert_eq!(after, second);
    let first_after = store.get_turn_job("job_1").await.unwrap().unwrap();
    assert_eq!(first_after, leased.job);
    db.cleanup().await;
}

#[tokio::test]
async fn duplicate_prompt_id_in_one_session_is_rejected() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let first = queued_job("job_1", "sess_1", "msg_same");
    let second = queued_job("job_2", "sess_1", "msg_same");
    store.insert_turn_job(&first, 1_000).await.unwrap();
    let err = store.insert_turn_job(&second, 1_001).await.unwrap_err();
    assert!(matches!(err, StoreError::Conflict(_)), "{err}");
    assert_eq!(
        store.list_turn_jobs_for_session("sess_1").await.unwrap(),
        vec![first]
    );
    db.cleanup().await;
}

#[tokio::test]
async fn schedulable_heads_are_machine_scoped_fifo_and_interactive_first() {
    use berry_protocol::TurnJobClass;
    use berry_store::{NewMachine, NewSession};

    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .upsert_machine(NewMachine {
            id: "m1".into(),
            online: true,
            ..Default::default()
        })
        .await
        .unwrap();
    for (id, machine) in [("sess_a", "m1"), ("sess_b", "m1"), ("sess_c", "m2")] {
        store
            .create_session(NewSession {
                id: Some(id.to_string()),
                machine_id: Some(machine.to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
    }
    let mut task_head = queued_job("job_a1", "sess_a", "msg_a1");
    task_head.class = TurnJobClass::Background;
    task_head.queued_at_ms = 1_000;
    let user_behind = queued_job("job_a2", "sess_a", "msg_a2");
    // Same session: the interactive job behind the background head must not
    // overtake its session head.
    store.insert_turn_job(&task_head, 1_000).await.unwrap();
    store.insert_turn_job(&user_behind, 1_001).await.unwrap();

    let mut user_other = queued_job("job_b1", "sess_b", "msg_b1");
    user_other.queued_at_ms = 1_200;
    store.insert_turn_job(&user_other, 1_200).await.unwrap();
    let elsewhere = queued_job("job_c1", "sess_c", "msg_c1");
    store.insert_turn_job(&elsewhere, 900).await.unwrap();

    let heads = store
        .list_schedulable_turn_jobs_for_machine("m1")
        .await
        .unwrap();
    let ids: Vec<&str> = heads.iter().map(|job| job.job_id.as_str()).collect();
    assert_eq!(ids, vec!["job_b1", "job_a1"]);

    // Once sess_b has an in-flight job it leaves the schedulable set.
    let offered = store
        .apply_turn_job_command("job_b1", &offer(&user_other, "lease_b", "turn_b"), 1_300)
        .await
        .unwrap();
    assert!(offered.accepted);
    let heads = store
        .list_schedulable_turn_jobs_for_machine("m1")
        .await
        .unwrap();
    let ids: Vec<&str> = heads.iter().map(|job| job.job_id.as_str()).collect();
    assert_eq!(ids, vec!["job_a1"]);
    assert_eq!(
        store
            .count_in_flight_turn_jobs_for_machine("m1")
            .await
            .unwrap(),
        1
    );
    assert_eq!(
        store
            .count_in_flight_turn_jobs_for_machine("m2")
            .await
            .unwrap(),
        0
    );
    db.cleanup().await;
}

#[tokio::test]
async fn command_id_is_stored_and_lookupable() {
    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    let job = queued_job("job_cmd", "sess_cmd", "msg_cmd").with_command_id("cmd_1");
    store.insert_turn_job(&job, 1_000).await.unwrap();
    let loaded = store
        .find_turn_job_by_command_id("cmd_1")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(loaded, job);
    assert_eq!(loaded.command_id.as_deref(), Some("cmd_1"));

    let offered = store
        .apply_turn_job_command("job_cmd", &offer(&job, "lease_cmd", "turn_cmd"), 1_100)
        .await
        .unwrap();
    assert_eq!(offered.job.command_id.as_deref(), Some("cmd_1"));
    assert_eq!(
        store
            .find_turn_job_by_command_id("cmd_1")
            .await
            .unwrap()
            .unwrap(),
        offered.job
    );

    // attach works only while the job had no command id.
    let no_cmd = queued_job("job_nocmd", "sess_nocmd", "msg_nocmd");
    store.insert_turn_job(&no_cmd, 1_000).await.unwrap();
    store
        .attach_turn_job_command("job_nocmd", "cmd_late")
        .await
        .unwrap();
    assert_eq!(
        store
            .get_turn_job("job_nocmd")
            .await
            .unwrap()
            .unwrap()
            .command_id
            .as_deref(),
        Some("cmd_late")
    );
    store
        .attach_turn_job_command("job_nocmd", "cmd_other")
        .await
        .unwrap();
    assert_eq!(
        store
            .get_turn_job("job_nocmd")
            .await
            .unwrap()
            .unwrap()
            .command_id
            .as_deref(),
        Some("cmd_late")
    );
    db.cleanup().await;
}

#[tokio::test]
async fn same_timestamp_queue_heads_follow_insertion_sequence() {
    use berry_protocol::TurnJobClass;
    use berry_store::{NewMachine, NewSession};

    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .upsert_machine(NewMachine {
            id: "m1".into(),
            online: true,
            ..Default::default()
        })
        .await
        .unwrap();
    for id in ["tie_a", "tie_b"] {
        store
            .create_session(NewSession {
                id: Some(id.to_string()),
                machine_id: Some("m1".to_string()),
                ..Default::default()
            })
            .await
            .unwrap();
    }
    let mut first = queued_job("job_z_first", "tie_a", "msg_first");
    first.class = TurnJobClass::Interactive;
    first.queued_at_ms = 2_000;
    let mut second = queued_job("job_a_second", "tie_b", "msg_second");
    second.class = TurnJobClass::Interactive;
    second.queued_at_ms = 2_000;
    // Random ids sort the opposite way of insertion: only job_seq keeps the
    // true FIFO order for prompts enqueued in the same millisecond.
    store.insert_turn_job(&first, 2_000).await.unwrap();
    store.insert_turn_job(&second, 2_000).await.unwrap();
    let heads = store
        .list_schedulable_turn_jobs_for_machine("m1")
        .await
        .unwrap();
    let ids: Vec<&str> = heads.iter().map(|job| job.job_id.as_str()).collect();
    assert_eq!(ids, vec!["job_z_first", "job_a_second"]);
    db.cleanup().await;
}

#[tokio::test]
async fn session_delete_cascade_removes_turn_jobs() {
    use berry_store::{NewMachine, NewSession};

    let Some(db) = TempDb::new().await else {
        eprintln!("{SKIP}");
        return;
    };
    let store = &db.store;
    store
        .upsert_machine(NewMachine {
            id: "m_purge".into(),
            online: true,
            ..Default::default()
        })
        .await
        .unwrap();
    store
        .create_session(NewSession {
            id: Some("sess_purge".to_string()),
            machine_id: Some("m_purge".to_string()),
            ..Default::default()
        })
        .await
        .unwrap();
    let job = queued_job("job_purge", "sess_purge", "msg_purge");
    store.insert_turn_job(&job, 1_000).await.unwrap();
    let purged = store.delete_session_cascade("sess_purge").await.unwrap();
    assert_eq!(purged.turn_jobs, 1);
    assert!(store.get_turn_job("job_purge").await.unwrap().is_none());
    db.cleanup().await;
}
