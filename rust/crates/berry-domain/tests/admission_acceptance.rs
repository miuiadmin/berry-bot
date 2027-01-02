//! `2.2-W1-01` turn-admission acceptance matrix: cancellation, steer,
//! timeout/lease-expiry and generational lease adoption across every phase.

use berry_domain::admission::{
    apply_steer_supersede, apply_turn_job, expire_lease_on_timeout, lease_expired,
};
use berry_protocol::{
    BlockedBy, TurnJob, TurnJobAction, TurnJobClass, TurnJobCommand, TurnJobEffect, TurnJobOutcome,
    TurnJobRejection, TurnJobState,
};

fn queued() -> TurnJob {
    TurnJob::queued(
        "job_a",
        "sess_a",
        Some("msg_a".into()),
        TurnJobClass::Interactive,
        1_000,
        BlockedBy::MachineCapacity,
    )
}

fn cmd(job: &TurnJob, lease: Option<&str>, action: TurnJobAction) -> TurnJobCommand {
    TurnJobCommand {
        job_id: job.job_id.clone(),
        expected_revision: job.revision,
        expected_attempt: job.attempt,
        lease_id: lease.map(str::to_string),
        action,
    }
}

fn offer(job: &TurnJob, lease: &str, turn: &str, conn: Option<u64>, now: i64) -> TurnJob {
    let decision = apply_turn_job(
        job,
        &cmd(
            job,
            None,
            TurnJobAction::Offer {
                lease_id: lease.into(),
                turn_id: turn.into(),
                lease_ttl_ms: 10_000,
                conn_id: conn,
            },
        ),
        now,
    );
    assert!(decision.accepted, "offer must be accepted");
    decision.job
}

fn start(job: &TurnJob, lease: &str, now: i64) -> TurnJob {
    let decision = apply_turn_job(job, &cmd(job, Some(lease), TurnJobAction::Start), now);
    assert!(decision.accepted, "start must be accepted");
    decision.job
}

fn accept(job: &TurnJob, lease: &str, now: i64) -> TurnJob {
    let decision = apply_turn_job(job, &cmd(job, Some(lease), TurnJobAction::Accept), now);
    assert!(decision.accepted, "accept must be accepted");
    decision.job
}

#[test]
fn cancel_matrix_queued_leased_accepted_running_cancelling_and_terminal() {
    // 1. Queued cancel: ends immediately, no SendCancel, no start clock.
    let q = queued();
    let d = apply_turn_job(
        &q,
        &cmd(
            &q,
            None,
            TurnJobAction::Cancel {
                reason: Some("user".into()),
            },
        ),
        1_100,
    );
    assert!(d.accepted);
    assert_eq!(d.job.revision, 1);
    assert_eq!(
        d.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Cancelled,
            ended_at_ms: 1_100,
            started_at_ms: None,
            error_code: None
        }
    );
    assert_eq!(d.effects, vec![TurnJobEffect::WakeScheduler]);
    // Terminal absorbs a second cancel.
    let again = apply_turn_job(
        &d.job,
        &cmd(&d.job, None, TurnJobAction::Cancel { reason: None }),
        1_200,
    );
    assert_eq!(again.rejection, Some(TurnJobRejection::Terminal));
    assert_eq!(again.job, d.job);

    // 2. Leased cancel -> cancelling with lease and no start clock.
    let leased = offer(&q, "lease_1", "turn_1", Some(7), 1_100);
    let d = apply_turn_job(
        &leased,
        &cmd(
            &leased,
            Some("lease_1"),
            TurnJobAction::Cancel {
                reason: Some("user".into()),
            },
        ),
        1_200,
    );
    assert!(d.accepted);
    assert_eq!(
        d.job.state,
        TurnJobState::Cancelling {
            lease_id: Some("lease_1".into()),
            conn_id: Some(7),
            requested_at_ms: 1_200,
            started_at_ms: None,
            lease_expires_at_ms: Some(11_100),
        }
    );
    assert_eq!(
        d.effects,
        vec![TurnJobEffect::SendCancel {
            job_id: "job_a".into(),
            turn_id: Some("turn_1".into()),
            lease_id: Some("lease_1".into()),
            reason: Some("user".into()),
        }]
    );
    // Cancelling rejects a second cancel and stale lease, then End closes it.
    let double = apply_turn_job(
        &d.job,
        &cmd(
            &d.job,
            Some("lease_1"),
            TurnJobAction::Cancel { reason: None },
        ),
        1_250,
    );
    assert_eq!(double.rejection, Some(TurnJobRejection::InvalidTransition));
    let stale = apply_turn_job(
        &d.job,
        &cmd(
            &d.job,
            Some("lease_old"),
            TurnJobAction::Cancel { reason: None },
        ),
        1_250,
    );
    assert_eq!(
        stale.rejection,
        Some(TurnJobRejection::InvalidTransition),
        "cancelling only accepts End/Renew; a second cancel never sends a second SendCancel"
    );
    let ended = apply_turn_job(
        &d.job,
        &cmd(
            &d.job,
            Some("lease_1"),
            TurnJobAction::End {
                outcome: TurnJobOutcome::Cancelled,
                error_code: None,
            },
        ),
        1_300,
    );
    assert!(ended.accepted);
    assert!(matches!(
        ended.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Cancelled,
            started_at_ms: None,
            ..
        }
    ));

    // 3. Accepted cancel enters cancelling; cancel requires the lease.
    let accepted = accept(&leased, "lease_1", 1_150);
    let missing = apply_turn_job(
        &accepted,
        &cmd(&accepted, None, TurnJobAction::Cancel { reason: None }),
        1_200,
    );
    assert_eq!(missing.rejection, Some(TurnJobRejection::MissingLease));
    assert_eq!(missing.job, accepted);
    let d = apply_turn_job(
        &accepted,
        &cmd(
            &accepted,
            Some("lease_1"),
            TurnJobAction::Cancel {
                reason: Some("steer".into()),
            },
        ),
        1_200,
    );
    assert!(matches!(
        d.job.state,
        TurnJobState::Cancelling {
            started_at_ms: None,
            ..
        }
    ));

    // 4. Running cancel preserves the start clock in Cancelling and Ended;
    //    a stale lease is rejected before any transition.
    let running = start(&accepted, "lease_1", 1_200);
    let stale = apply_turn_job(
        &running,
        &cmd(
            &running,
            Some("lease_old"),
            TurnJobAction::Cancel { reason: None },
        ),
        1_250,
    );
    assert_eq!(stale.rejection, Some(TurnJobRejection::StaleLease));
    assert_eq!(stale.job, running);
    let d = apply_turn_job(
        &running,
        &cmd(
            &running,
            Some("lease_1"),
            TurnJobAction::Cancel {
                reason: Some("user".into()),
            },
        ),
        1_300,
    );
    assert!(d.accepted);
    assert_eq!(
        d.job.state,
        TurnJobState::Cancelling {
            lease_id: Some("lease_1".into()),
            conn_id: Some(7),
            requested_at_ms: 1_300,
            started_at_ms: Some(1_200),
            lease_expires_at_ms: Some(11_100),
        }
    );
    let ended = apply_turn_job(
        &d.job,
        &cmd(
            &d.job,
            Some("lease_1"),
            TurnJobAction::End {
                outcome: TurnJobOutcome::Cancelled,
                error_code: None,
            },
        ),
        1_400,
    );
    assert_eq!(
        ended.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Cancelled,
            ended_at_ms: 1_400,
            started_at_ms: Some(1_200),
            error_code: None,
        }
    );
}

#[test]
fn steer_matrix_supersedes_old_in_flight_turn_and_frees_single_flight_for_new_job() {
    // Old job from queue A: started and running under lease_old.
    let mut old_queued = queued();
    old_queued.job_id = "job_old".into();
    old_queued.prompt_message_id = Some("msg_old".into());
    let old_running = start(
        &offer(&old_queued, "lease_old", "turn_old", Some(7), 1_200),
        "lease_old",
        1_300,
    );

    // Steer supersedes via End(Cancelled, "superseded") fenced by lease.
    let stale = apply_steer_supersede(
        &old_running,
        &cmd(&old_running, Some("lease_wrong"), TurnJobAction::Start),
        1_400,
    );
    assert_eq!(stale.rejection, Some(TurnJobRejection::StaleLease));
    assert_eq!(stale.job, old_running);

    let retired = apply_steer_supersede(
        &old_running,
        &cmd(&old_running, Some("lease_old"), TurnJobAction::Start),
        1_400,
    );
    assert!(retired.accepted);
    assert_eq!(
        retired.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Cancelled,
            ended_at_ms: 1_400,
            started_at_ms: Some(1_300),
            error_code: Some("superseded".into()),
        }
    );
    assert_eq!(retired.effects, vec![TurnJobEffect::WakeScheduler]);

    // The steered prompt is a fresh job (same session, new prompt) that can
    // be offered under its own lease with an independent attempt counter.
    let fresh = TurnJob::queued(
        "job_new",
        "sess_a",
        Some("msg_new".into()),
        TurnJobClass::Interactive,
        1_400,
        BlockedBy::SessionTurn,
    );
    let d = apply_turn_job(
        &fresh,
        &cmd(
            &fresh,
            None,
            TurnJobAction::Offer {
                lease_id: "lease_new".into(),
                turn_id: "turn_new".into(),
                lease_ttl_ms: 10_000,
                conn_id: Some(7),
            },
        ),
        1_450,
    );
    assert!(d.accepted);
    assert_eq!(d.job.attempt, 1);
    assert_eq!(d.job.turn_id.as_deref(), Some("turn_new"));
    assert_eq!(d.job.job_id, "job_new");
    // Old job terminal cannot be revived by a late command.
    let late = apply_turn_job(
        &retired.job,
        &cmd(
            &retired.job,
            Some("lease_old"),
            TurnJobAction::Renew {
                lease_ttl_ms: 10_000,
                conn_id: Some(8),
            },
        ),
        1_500,
    );
    assert_eq!(late.rejection, Some(TurnJobRejection::Terminal));
}

#[test]
fn timeout_matrix_expired_old_connection_lease_closes_and_live_conn_renews() {
    let q = queued();
    let leased = offer(&q, "lease_1", "turn_1", Some(7), 1_000);
    assert_eq!(leased.state.lease_expires_at_ms(), Some(11_000));
    assert!(!lease_expired(&leased, 11_000));
    assert!(lease_expired(&leased, 11_001));

    // Same live connection: not a timeout expiry (renewal path instead).
    assert!(
        expire_lease_on_timeout(&leased, Some(7), 11_001).is_none(),
        "same-connection lease is renewed, not expired"
    );
    // Unknown holder (conn_id absent): cannot prove stale, leave for renewal.
    let no_conn = offer(&q, "lease_2", "turn_1", None, 1_000);
    assert!(expire_lease_on_timeout(&no_conn, Some(8), 11_001).is_none());
    // Not yet expired: no decision.
    assert!(expire_lease_on_timeout(&leased, Some(8), 11_000).is_none());

    // Old generation connection 7, live connection 8: expired lease closes.
    let d = expire_lease_on_timeout(&leased, Some(8), 11_001).expect("expired lease must close");
    assert!(d.accepted);
    assert_eq!(
        d.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Interrupted,
            ended_at_ms: 11_001,
            started_at_ms: None,
            error_code: Some("lease_expired".into()),
        }
    );
    assert_eq!(d.effects, vec![TurnJobEffect::WakeScheduler]);

    // Accepted expired under old conn also closes.
    let accepted = accept(&leased, "lease_1", 1_100);
    let d = expire_lease_on_timeout(&accepted, Some(8), 12_000).unwrap();
    assert!(matches!(
        d.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Interrupted,
            error_code: Some(ref code),
            ..
        } if code == "lease_expired"
    ));

    // Running leases are not reaped by the timeout helper (turn heartbeat /
    // progress owns that path; the sweep renews them).
    let running = start(&accepted, "lease_1", 1_200);
    assert!(expire_lease_on_timeout(&running, Some(8), 12_000).is_none());
    // Queued job has no lease and cannot time out.
    assert!(expire_lease_on_timeout(&q, Some(8), 99_000).is_none());
    assert!(!lease_expired(&q, 99_000));
}

#[test]
fn generation_lease_matrix_renew_adopts_new_conn_and_old_generation_fences_hold() {
    let q = queued();
    let leased = offer(&q, "lease_gen1", "turn_1", Some(1), 1_000);
    assert_eq!(leased.state.lease_conn_id(), Some(1));
    let accepted = accept(&leased, "lease_gen1", 1_050);
    let running = start(&accepted, "lease_gen1", 1_100);

    // Generation move: renew adopts connection 2 without bumping revision.
    let renewed = apply_turn_job(
        &running,
        &cmd(
            &running,
            Some("lease_gen1"),
            TurnJobAction::Renew {
                lease_ttl_ms: 8_000,
                conn_id: Some(2),
            },
        ),
        3_000,
    );
    assert!(renewed.accepted);
    assert_eq!(renewed.job.revision, running.revision);
    assert_eq!(renewed.job.state.lease_conn_id(), Some(2));
    assert_eq!(renewed.job.state.lease_expires_at_ms(), Some(11_000));
    assert!(renewed.effects.is_empty());

    // Old connection identity is now stale: an expired copy held by conn 1
    // gets reaped, while the adopted state continues.
    let mut old_generation = running.clone();
    old_generation.state = TurnJobState::Accepted {
        lease_id: "lease_gen1".into(),
        conn_id: Some(1),
        accepted_at_ms: 1_050,
        lease_expires_at_ms: 2_000,
    };
    let reaped =
        expire_lease_on_timeout(&old_generation, Some(2), 3_000).expect("old generation lease");
    assert!(matches!(
        reaped.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Interrupted,
            error_code: Some(ref code),
            ..
        } if code == "lease_expired"
    ));

    // Fences still hold after the generation move: stale revision/attempt/
    // lease and wrong job are all rejected without mutation.
    for command in [
        TurnJobCommand {
            job_id: "job_other".into(),
            ..cmd(&renewed.job, Some("lease_gen1"), TurnJobAction::Progress)
        },
        TurnJobCommand {
            expected_revision: renewed.job.revision - 1,
            ..cmd(&renewed.job, Some("lease_gen1"), TurnJobAction::Progress)
        },
        TurnJobCommand {
            expected_attempt: renewed.job.attempt + 1,
            ..cmd(&renewed.job, Some("lease_gen1"), TurnJobAction::Progress)
        },
        cmd(&renewed.job, Some("lease_gen0"), TurnJobAction::Progress),
    ] {
        let decision = apply_turn_job(&renewed.job, &command, 3_100);
        assert!(!decision.accepted);
        assert_eq!(decision.job, renewed.job);
        assert!(decision.effects.is_empty());
    }

    // The adopted lease keeps working: progress + end preserve started_at.
    let progressed = apply_turn_job(
        &renewed.job,
        &cmd(&renewed.job, Some("lease_gen1"), TurnJobAction::Progress),
        3_200,
    );
    assert!(progressed.accepted);
    assert_eq!(progressed.job.revision, renewed.job.revision);
    let ended = apply_turn_job(
        &progressed.job,
        &cmd(
            &progressed.job,
            Some("lease_gen1"),
            TurnJobAction::End {
                outcome: TurnJobOutcome::Completed,
                error_code: None,
            },
        ),
        3_300,
    );
    assert_eq!(
        ended.job.state,
        TurnJobState::Ended {
            outcome: TurnJobOutcome::Completed,
            ended_at_ms: 3_300,
            started_at_ms: Some(1_100),
            error_code: None,
        }
    );
}
