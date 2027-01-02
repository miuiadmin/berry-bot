//! Pure turn-admission reducer (`2.2-W1-01` / `2.2-W1-03`).
//!
//! One durable [`TurnJob`] per prompt attempt; every transition is a pure
//! function of the current job, a fully fenced command and the hub clock.
//! Stale commands (wrong job/revision/attempt/lease), illegal transitions
//! and anything sent to a terminal job return the job unchanged with a
//! [`TurnJobRejection`] and no effects — callers never repair state with
//! side lists.

use berry_protocol::{
    BlockedBy, TurnJob, TurnJobAction, TurnJobCommand, TurnJobDecision, TurnJobEffect,
    TurnJobOutcome, TurnJobRejection, TurnJobState,
};

fn reject(job: &TurnJob, rejection: TurnJobRejection) -> TurnJobDecision {
    TurnJobDecision::rejected(job.clone(), rejection)
}

/// Check the command's lease against the state's current lease. Only call
/// for states/actions that need a lease.
fn check_lease(job: &TurnJob, command: &TurnJobCommand) -> Result<(), TurnJobRejection> {
    let current = job.state.lease_id();
    match (current, command.lease_id.as_deref()) {
        (Some(current), Some(given)) if current == given => Ok(()),
        (Some(_), None) => Err(TurnJobRejection::MissingLease),
        (Some(_), Some(_)) => Err(TurnJobRejection::StaleLease),
        (None, Some(_)) => Err(TurnJobRejection::StaleLease),
        (None, None) => Err(TurnJobRejection::MissingLease),
    }
}

/// Apply one fenced command to `job` at hub-clock `now_ms`.
///
/// Order of gates: job identity -> terminal absorb -> revision -> attempt ->
/// action-specific state + lease checks. An accepted transition bumps
/// `revision` (except progress-only updates, which are coalesced and never
/// bump it), stamps the phase's immutable timestamp and returns effects.
pub fn apply_turn_job(job: &TurnJob, command: &TurnJobCommand, now_ms: i64) -> TurnJobDecision {
    if command.job_id != job.job_id {
        return reject(job, TurnJobRejection::WrongJob);
    }
    if job.state.is_terminal() {
        return reject(job, TurnJobRejection::Terminal);
    }
    if command.expected_revision != job.revision {
        return reject(job, TurnJobRejection::StaleRevision);
    }
    if command.expected_attempt != job.attempt {
        return reject(job, TurnJobRejection::StaleAttempt);
    }

    match &command.action {
        TurnJobAction::Offer {
            lease_id,
            turn_id,
            lease_ttl_ms,
            conn_id,
        } => {
            if !matches!(job.state, TurnJobState::Queued { .. }) {
                return reject(job, TurnJobRejection::InvalidTransition);
            }
            if lease_id.trim().is_empty()
                || turn_id.trim().is_empty()
                || job.turn_id.as_deref().is_some_and(|known| known != turn_id)
            {
                return reject(job, TurnJobRejection::InvalidIdentity);
            }
            let mut next = job.clone();
            next.turn_id = Some(turn_id.clone());
            next.attempt = job.attempt.saturating_add(1);
            next.first_leased_at_ms = Some(job.first_leased_at_ms.unwrap_or(now_ms));
            next.revision = job.revision.saturating_add(1);
            next.state = TurnJobState::Leased {
                lease_id: lease_id.clone(),
                conn_id: *conn_id,
                leased_at_ms: now_ms,
                lease_expires_at_ms: now_ms.saturating_add(*lease_ttl_ms as i64),
            };
            TurnJobDecision::accepted(
                next,
                vec![TurnJobEffect::SendPrompt {
                    job_id: job.job_id.clone(),
                    turn_id: turn_id.clone(),
                    attempt: job.attempt.saturating_add(1),
                    lease_id: lease_id.clone(),
                }],
            )
        }
        TurnJobAction::Accept => {
            if !matches!(job.state, TurnJobState::Leased { .. }) {
                return reject(job, TurnJobRejection::InvalidTransition);
            }
            if let Err(rejection) = check_lease(job, command) {
                return reject(job, rejection);
            }
            let lease_id = command.lease_id.clone().unwrap_or_default();
            let conn_id = job.state.lease_conn_id();
            let lease_expires_at_ms = job.state.lease_expires_at_ms().unwrap_or(now_ms);
            let mut next = job.clone();
            next.revision = job.revision.saturating_add(1);
            next.state = TurnJobState::Accepted {
                lease_id,
                conn_id,
                accepted_at_ms: now_ms,
                lease_expires_at_ms,
            };
            TurnJobDecision::accepted(next, Vec::new())
        }
        TurnJobAction::Start => {
            let (lease_id, conn_id, lease_expires_at_ms) = match &job.state {
                TurnJobState::Leased {
                    lease_id,
                    conn_id,
                    lease_expires_at_ms,
                    ..
                }
                | TurnJobState::Accepted {
                    lease_id,
                    conn_id,
                    lease_expires_at_ms,
                    ..
                } => (lease_id.clone(), *conn_id, *lease_expires_at_ms),
                _ => return reject(job, TurnJobRejection::InvalidTransition),
            };
            if let Err(rejection) = check_lease(job, command) {
                return reject(job, rejection);
            }
            let mut next = job.clone();
            next.revision = job.revision.saturating_add(1);
            next.state = TurnJobState::Running {
                lease_id,
                conn_id,
                started_at_ms: now_ms,
                last_progress_at_ms: None,
                lease_expires_at_ms,
            };
            TurnJobDecision::accepted(next, Vec::new())
        }
        TurnJobAction::Progress => {
            let (lease_id, conn_id, lease_expires_at_ms, started_at_ms) = match &job.state {
                TurnJobState::Running {
                    lease_id,
                    conn_id,
                    started_at_ms,
                    lease_expires_at_ms,
                    ..
                } => (
                    lease_id.clone(),
                    *conn_id,
                    *lease_expires_at_ms,
                    *started_at_ms,
                ),
                _ => return reject(job, TurnJobRejection::InvalidTransition),
            };
            if let Err(rejection) = check_lease(job, command) {
                return reject(job, rejection);
            }
            let mut next = job.clone();
            // Progress-only updates are coalesced by the store and never bump
            // revision (no per-token CAS churn).
            next.state = TurnJobState::Running {
                lease_id,
                conn_id,
                started_at_ms: started_at_ms.max(0),
                last_progress_at_ms: Some(now_ms),
                lease_expires_at_ms,
            };
            TurnJobDecision::accepted(next, Vec::new())
        }
        TurnJobAction::Renew {
            lease_ttl_ms,
            conn_id,
        } => {
            let renewable = matches!(
                job.state,
                TurnJobState::Leased { .. }
                    | TurnJobState::Accepted { .. }
                    | TurnJobState::Running { .. }
                    | TurnJobState::Cancelling {
                        lease_id: Some(_),
                        ..
                    }
            );
            if !renewable {
                return reject(job, TurnJobRejection::InvalidTransition);
            }
            if let Err(rejection) = check_lease(job, command) {
                return reject(job, rejection);
            }
            let expires = now_ms.saturating_add(*lease_ttl_ms as i64);
            let mut next = job.clone();
            match &mut next.state {
                TurnJobState::Leased {
                    conn_id: current,
                    lease_expires_at_ms,
                    ..
                }
                | TurnJobState::Accepted {
                    conn_id: current,
                    lease_expires_at_ms,
                    ..
                }
                | TurnJobState::Running {
                    conn_id: current,
                    lease_expires_at_ms,
                    ..
                } => {
                    if conn_id.is_some() {
                        *current = *conn_id;
                    }
                    *lease_expires_at_ms = expires;
                }
                TurnJobState::Cancelling {
                    conn_id: current,
                    lease_expires_at_ms,
                    ..
                } => {
                    if conn_id.is_some() {
                        *current = *conn_id;
                    }
                    *lease_expires_at_ms = Some(expires);
                }
                _ => return reject(job, TurnJobRejection::InvalidTransition),
            }
            // Lease renewal never bumps revision: it is periodic maintenance
            // like progress, fenced by the same lease id and attempt.
            TurnJobDecision::accepted(next, Vec::new())
        }
        TurnJobAction::Requeue { blocked_by } => {
            if !matches!(
                job.state,
                TurnJobState::Leased { .. } | TurnJobState::Accepted { .. }
            ) {
                return reject(job, TurnJobRejection::InvalidTransition);
            }
            if let Err(rejection) = check_lease(job, command) {
                return reject(job, rejection);
            }
            let mut next = job.clone();
            next.revision = job.revision.saturating_add(1);
            next.state = TurnJobState::Queued {
                blocked_by: *blocked_by,
            };
            // attempt and turn_id stay: the next Offer bumps attempt only
            // after this lease was proven not held.
            TurnJobDecision::accepted(next, vec![TurnJobEffect::WakeScheduler])
        }
        TurnJobAction::Cancel { reason } => match &job.state {
            TurnJobState::Queued { .. } => {
                let mut next = job.clone();
                next.revision = job.revision.saturating_add(1);
                next.state = TurnJobState::Ended {
                    outcome: TurnJobOutcome::Cancelled,
                    ended_at_ms: now_ms,
                    started_at_ms: None,
                    error_code: None,
                };
                TurnJobDecision::accepted(next, vec![TurnJobEffect::WakeScheduler])
            }
            TurnJobState::Leased { .. }
            | TurnJobState::Accepted { .. }
            | TurnJobState::Running { .. } => {
                if let Err(rejection) = check_lease(job, command) {
                    return reject(job, rejection);
                }
                let lease_id = command.lease_id.clone();
                let started_at_ms = job.state.starts_at_ms();
                let conn_id = job.state.lease_conn_id();
                let lease_expires_at_ms = job.state.lease_expires_at_ms();
                let mut next = job.clone();
                next.revision = job.revision.saturating_add(1);
                next.state = TurnJobState::Cancelling {
                    lease_id: lease_id.clone(),
                    conn_id,
                    requested_at_ms: now_ms,
                    started_at_ms,
                    lease_expires_at_ms,
                };
                TurnJobDecision::accepted(
                    next,
                    vec![TurnJobEffect::SendCancel {
                        job_id: job.job_id.clone(),
                        turn_id: job.turn_id.clone(),
                        lease_id,
                        reason: reason.clone(),
                    }],
                )
            }
            _ => reject(job, TurnJobRejection::InvalidTransition),
        },
        TurnJobAction::End {
            outcome,
            error_code,
        } => {
            let (lease_required, started_at_ms) = match &job.state {
                // A queued job closed by the hub itself (for example a prompt
                // steered into the running turn instead of starting its own).
                TurnJobState::Queued { .. } => (false, None),
                TurnJobState::Leased { .. } | TurnJobState::Accepted { .. } => (true, None),
                TurnJobState::Running { .. } => (true, job.state.starts_at_ms()),
                TurnJobState::Cancelling {
                    lease_id,
                    started_at_ms,
                    ..
                } => (lease_id.is_some(), *started_at_ms),
                _ => return reject(job, TurnJobRejection::InvalidTransition),
            };
            if lease_required && let Err(rejection) = check_lease(job, command) {
                return reject(job, rejection);
            }
            let mut next = job.clone();
            next.revision = job.revision.saturating_add(1);
            next.state = TurnJobState::Ended {
                outcome: *outcome,
                ended_at_ms: now_ms,
                started_at_ms,
                error_code: error_code.clone(),
            };
            TurnJobDecision::accepted(next, vec![TurnJobEffect::WakeScheduler])
        }
        _ => reject(job, TurnJobRejection::InvalidTransition),
    }
}

/// Convenience: a queued job's blocker was recomputed by the scheduler.
/// Wait state is a derived projection, so this is not a ledger transition;
/// callers may use it when materializing a read model.
pub fn queued_blocker(job: &TurnJob) -> Option<BlockedBy> {
    match job.state {
        TurnJobState::Queued { blocked_by } => Some(blocked_by),
        _ => None,
    }
}

/// Whether the job's current lease deadline has passed at hub-clock `now_ms`.
/// Queued/ended jobs have no lease (`false`). The check is strict (`<`) so a
/// command at the exact deadline still sees a live lease.
pub fn lease_expired(job: &TurnJob, now_ms: i64) -> bool {
    job.state
        .lease_expires_at_ms()
        .is_some_and(|expires| expires < now_ms)
}

/// Retire an in-flight job whose prompt was superseded by a steered prompt
/// (`hub.steer` or the cancel+dispatch fallback): `End(Cancelled,
/// "superseded")` with the same lease fence, preserving the start clock when
/// the old turn had already started.
pub fn apply_steer_supersede(
    job: &TurnJob,
    command: &TurnJobCommand,
    now_ms: i64,
) -> TurnJobDecision {
    let mut command = command.clone();
    command.action = TurnJobAction::End {
        outcome: TurnJobOutcome::Cancelled,
        error_code: Some("superseded".to_string()),
    };
    apply_turn_job(job, &command, now_ms)
}

/// Timeout sweep for a lease held by an old runner connection (reconnect /
/// P12 generation move): when a `Leased`/`Accepted` lease has expired and its
/// recorded `conn_id` is not the machine's current live connection, close it
/// as `Interrupted(lease_expired)` so single-flight can recover. `Running`,
/// queued, unexpired or same-connection jobs return `None` (the caller renews
/// live jobs instead).
pub fn expire_lease_on_timeout(
    job: &TurnJob,
    live_conn_id: Option<u64>,
    now_ms: i64,
) -> Option<TurnJobDecision> {
    if !lease_expired(job, now_ms) {
        return None;
    }
    if !matches!(
        job.state,
        TurnJobState::Leased { .. } | TurnJobState::Accepted { .. }
    ) {
        return None;
    }
    let lease_id = job.state.lease_id()?.to_string();
    let conn_matches = job
        .state
        .lease_conn_id()
        .is_none_or(|current| Some(current) == live_conn_id);
    if conn_matches {
        return None;
    }
    let command = TurnJobCommand {
        job_id: job.job_id.clone(),
        expected_revision: job.revision,
        expected_attempt: job.attempt,
        lease_id: Some(lease_id),
        action: TurnJobAction::End {
            outcome: TurnJobOutcome::Interrupted,
            error_code: Some("lease_expired".to_string()),
        },
    };
    Some(apply_turn_job(job, &command, now_ms))
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{TurnJobClass, TurnJobRejection};

    fn queued_job() -> TurnJob {
        TurnJob::queued(
            "job_1",
            "sess_1",
            Some("msg_1".into()),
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

    fn offer(job: &TurnJob, lease: &str, turn_id: &str) -> TurnJobDecision {
        apply_turn_job(
            job,
            &cmd(
                job,
                None,
                TurnJobAction::Offer {
                    lease_id: lease.into(),
                    turn_id: turn_id.into(),
                    lease_ttl_ms: 10_000,
                    conn_id: None,
                },
            ),
            1_100,
        )
    }

    #[test]
    fn queued_to_offer_accept_start_progress_end_keeps_one_identity_and_ordered_clocks() {
        let job = queued_job();
        let d = offer(&job, "lease_1", "turn_1");
        assert!(d.accepted);
        assert_eq!(d.rejection, None);
        assert_eq!(d.job.revision, 1);
        assert_eq!(d.job.attempt, 1);
        assert_eq!(d.job.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(d.job.first_leased_at_ms, Some(1_100));
        assert_eq!(
            d.job.state,
            TurnJobState::Leased {
                lease_id: "lease_1".into(),
                conn_id: None,
                leased_at_ms: 1_100,
                lease_expires_at_ms: 11_100,
            }
        );
        assert_eq!(
            d.effects,
            vec![TurnJobEffect::SendPrompt {
                job_id: "job_1".into(),
                turn_id: "turn_1".into(),
                attempt: 1,
                lease_id: "lease_1".into(),
            }]
        );

        let d = apply_turn_job(
            &d.job,
            &cmd(&d.job, Some("lease_1"), TurnJobAction::Accept),
            1_200,
        );
        assert!(d.accepted);
        assert_eq!(
            d.job.state,
            TurnJobState::Accepted {
                lease_id: "lease_1".into(),
                conn_id: None,
                accepted_at_ms: 1_200,
                lease_expires_at_ms: 11_100
            }
        );

        let d = apply_turn_job(
            &d.job,
            &cmd(&d.job, Some("lease_1"), TurnJobAction::Start),
            1_300,
        );
        assert!(d.accepted);
        assert_eq!(
            d.job.state,
            TurnJobState::Running {
                lease_id: "lease_1".into(),
                conn_id: None,
                started_at_ms: 1_300,
                last_progress_at_ms: None,
                lease_expires_at_ms: 11_100
            }
        );

        let d = apply_turn_job(
            &d.job,
            &cmd(&d.job, Some("lease_1"), TurnJobAction::Progress),
            1_400,
        );
        assert!(d.accepted);
        assert_eq!(d.job.revision, 3, "progress never bumps revision");
        assert_eq!(
            d.job.state,
            TurnJobState::Running {
                lease_id: "lease_1".into(),
                conn_id: None,
                started_at_ms: 1_300,
                last_progress_at_ms: Some(1_400),
                lease_expires_at_ms: 11_100
            }
        );

        let d = apply_turn_job(
            &d.job,
            &cmd(
                &d.job,
                Some("lease_1"),
                TurnJobAction::End {
                    outcome: TurnJobOutcome::Completed,
                    error_code: None,
                },
            ),
            1_500,
        );
        assert!(d.accepted);
        assert_eq!(d.job.revision, 4);
        assert_eq!(
            d.job.state,
            TurnJobState::Ended {
                outcome: TurnJobOutcome::Completed,
                ended_at_ms: 1_500,
                started_at_ms: Some(1_300),
                error_code: None
            }
        );
        assert_eq!(d.effects, vec![TurnJobEffect::WakeScheduler]);
    }

    #[test]
    fn requeue_keeps_attempt_and_turn_id_then_next_offer_bumps_attempt() {
        let job = queued_job();
        let first = offer(&job, "lease_1", "turn_1").job;
        let requeued = apply_turn_job(
            &first,
            &cmd(
                &first,
                Some("lease_1"),
                TurnJobAction::Requeue {
                    blocked_by: BlockedBy::RunnerOffline,
                },
            ),
            1_200,
        );
        assert!(requeued.accepted);
        assert_eq!(requeued.job.attempt, 1);
        assert_eq!(requeued.job.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(
            requeued.job.state,
            TurnJobState::Queued {
                blocked_by: BlockedBy::RunnerOffline
            }
        );
        assert_eq!(requeued.effects, vec![TurnJobEffect::WakeScheduler]);

        let second = offer(&requeued.job, "lease_2", "turn_1");
        assert!(second.accepted);
        assert_eq!(second.job.attempt, 2);
        assert_eq!(second.job.turn_id.as_deref(), Some("turn_1"));
        assert_eq!(second.job.first_leased_at_ms, Some(1_100));
        assert_eq!(
            second.effects,
            vec![TurnJobEffect::SendPrompt {
                job_id: "job_1".into(),
                turn_id: "turn_1".into(),
                attempt: 2,
                lease_id: "lease_2".into(),
            }]
        );
        // A different turn identity is refused.
        let wrong = offer(&requeued.job, "lease_2b", "turn_other");
        assert!(!wrong.accepted);
        assert_eq!(wrong.rejection, Some(TurnJobRejection::InvalidIdentity));
        assert_eq!(wrong.job, requeued.job);
    }

    #[test]
    fn start_may_follow_leased_directly_when_accepted_receipt_was_lost() {
        let leased = offer(&queued_job(), "lease_1", "turn_1").job;
        let d = apply_turn_job(
            &leased,
            &cmd(&leased, Some("lease_1"), TurnJobAction::Start),
            1_200,
        );
        assert!(d.accepted);
        assert_eq!(d.job.started_at_ms(), Some(1_200));
    }

    #[test]
    fn stale_fences_are_rejected_without_mutation_or_effects() {
        let leased = offer(&queued_job(), "lease_1", "turn_1").job;

        let wrong_job = apply_turn_job(
            &leased,
            &TurnJobCommand {
                job_id: "job_other".into(),
                expected_revision: leased.revision,
                expected_attempt: leased.attempt,
                lease_id: Some("lease_1".into()),
                action: TurnJobAction::Start,
            },
            1_200,
        );
        assert_eq!(wrong_job.rejection, Some(TurnJobRejection::WrongJob));
        assert_eq!(wrong_job.job, leased);
        assert!(wrong_job.effects.is_empty());

        let mut stale_revision = cmd(&leased, Some("lease_1"), TurnJobAction::Start);
        stale_revision.expected_revision = leased.revision - 1;
        let d = apply_turn_job(&leased, &stale_revision, 1_200);
        assert_eq!(d.rejection, Some(TurnJobRejection::StaleRevision));
        assert_eq!(d.job, leased);

        let mut stale_attempt = cmd(&leased, Some("lease_1"), TurnJobAction::Start);
        stale_attempt.expected_attempt = 9;
        let d = apply_turn_job(&leased, &stale_attempt, 1_200);
        assert_eq!(d.rejection, Some(TurnJobRejection::StaleAttempt));
        assert_eq!(d.job, leased);

        let d = apply_turn_job(
            &leased,
            &cmd(&leased, Some("lease_old"), TurnJobAction::Start),
            1_200,
        );
        assert_eq!(d.rejection, Some(TurnJobRejection::StaleLease));
        assert_eq!(d.job, leased);

        let d = apply_turn_job(&leased, &cmd(&leased, None, TurnJobAction::Start), 1_200);
        assert_eq!(d.rejection, Some(TurnJobRejection::MissingLease));
        assert_eq!(d.job, leased);
    }

    #[test]
    fn terminal_is_absorbing_and_first_terminal_wins() {
        let leased = offer(&queued_job(), "lease_1", "turn_1").job;
        let started = apply_turn_job(
            &leased,
            &cmd(&leased, Some("lease_1"), TurnJobAction::Start),
            1_200,
        )
        .job;
        let ended = apply_turn_job(
            &started,
            &cmd(
                &started,
                Some("lease_1"),
                TurnJobAction::End {
                    outcome: TurnJobOutcome::Completed,
                    error_code: None,
                },
            ),
            1_300,
        )
        .job;

        let late = apply_turn_job(
            &ended,
            &cmd(
                &ended,
                Some("lease_1"),
                TurnJobAction::End {
                    outcome: TurnJobOutcome::Failed,
                    error_code: Some("late".into()),
                },
            ),
            1_400,
        );
        assert_eq!(late.rejection, Some(TurnJobRejection::Terminal));
        assert_eq!(late.job, ended);
        assert!(late.effects.is_empty());
    }

    #[test]
    fn cancel_queued_ends_without_sending_cancel_and_cancel_running_preserves_start_clock() {
        let job = queued_job();
        let d = apply_turn_job(
            &job,
            &cmd(
                &job,
                None,
                TurnJobAction::Cancel {
                    reason: Some("user".into()),
                },
            ),
            1_100,
        );
        assert!(d.accepted);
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
        assert!(d.job.revision == 1);

        let leased = offer(&job, "lease_1", "turn_1").job;
        let started = apply_turn_job(
            &leased,
            &cmd(&leased, Some("lease_1"), TurnJobAction::Start),
            1_200,
        )
        .job;
        let d = apply_turn_job(
            &started,
            &cmd(
                &started,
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
                conn_id: None,
                requested_at_ms: 1_300,
                started_at_ms: Some(1_200),
                lease_expires_at_ms: Some(11_100)
            }
        );
        assert_eq!(
            d.effects,
            vec![TurnJobEffect::SendCancel {
                job_id: "job_1".into(),
                turn_id: Some("turn_1".into()),
                lease_id: Some("lease_1".into()),
                reason: Some("user".into())
            }]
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
        assert!(ended.accepted);
        assert_eq!(
            ended.job.state,
            TurnJobState::Ended {
                outcome: TurnJobOutcome::Cancelled,
                ended_at_ms: 1_400,
                started_at_ms: Some(1_200),
                error_code: None
            }
        );
    }

    #[test]
    fn renew_extends_lease_and_adopts_connection_without_bumping_revision() {
        let job = queued_job();
        let leased = apply_turn_job(
            &job,
            &cmd(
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
        .job;
        assert_eq!(leased.state.lease_conn_id(), Some(7));
        assert_eq!(leased.state.lease_expires_at_ms(), Some(11_100));

        let renewed = apply_turn_job(
            &leased,
            &cmd(
                &leased,
                Some("lease_1"),
                TurnJobAction::Renew {
                    lease_ttl_ms: 5_000,
                    conn_id: Some(8),
                },
            ),
            10_000,
        );
        assert!(renewed.accepted);
        assert_eq!(renewed.job.revision, leased.revision);
        assert_eq!(renewed.job.state.lease_conn_id(), Some(8));
        assert_eq!(renewed.job.state.lease_expires_at_ms(), Some(15_000));
        assert!(renewed.effects.is_empty());

        let stale = apply_turn_job(
            &renewed.job,
            &cmd(
                &renewed.job,
                Some("lease_old"),
                TurnJobAction::Renew {
                    lease_ttl_ms: 5_000,
                    conn_id: Some(8),
                },
            ),
            10_100,
        );
        assert_eq!(stale.rejection, Some(TurnJobRejection::StaleLease));
        assert_eq!(stale.job, renewed.job);

        let queued_renew = apply_turn_job(
            &job,
            &cmd(
                &job,
                None,
                TurnJobAction::Renew {
                    lease_ttl_ms: 5_000,
                    conn_id: Some(8),
                },
            ),
            1_200,
        );
        assert_eq!(
            queued_renew.rejection,
            Some(TurnJobRejection::InvalidTransition)
        );
    }

    #[test]
    fn end_may_close_a_queued_job_without_a_start_clock() {
        let job = queued_job();
        let d = apply_turn_job(
            &job,
            &cmd(
                &job,
                None,
                TurnJobAction::End {
                    outcome: TurnJobOutcome::Completed,
                    error_code: Some("steered_into_active_turn".into()),
                },
            ),
            1_100,
        );
        assert!(d.accepted);
        assert_eq!(
            d.job.state,
            TurnJobState::Ended {
                outcome: TurnJobOutcome::Completed,
                ended_at_ms: 1_100,
                started_at_ms: None,
                error_code: Some("steered_into_active_turn".into()),
            }
        );
        assert_eq!(d.effects, vec![TurnJobEffect::WakeScheduler]);
    }

    #[test]
    fn illegal_transitions_are_rejected() {
        let job = queued_job();
        let accept = apply_turn_job(&job, &cmd(&job, None, TurnJobAction::Accept), 1_100);
        assert_eq!(accept.rejection, Some(TurnJobRejection::InvalidTransition));

        let start = apply_turn_job(&job, &cmd(&job, None, TurnJobAction::Start), 1_100);
        assert_eq!(start.rejection, Some(TurnJobRejection::InvalidTransition));

        let requeue = apply_turn_job(
            &job,
            &cmd(
                &job,
                None,
                TurnJobAction::Requeue {
                    blocked_by: BlockedBy::RunnerOffline,
                },
            ),
            1_100,
        );
        assert_eq!(requeue.rejection, Some(TurnJobRejection::InvalidTransition));

        let leased = offer(&job, "lease_1", "turn_1").job;
        let progress = apply_turn_job(
            &leased,
            &cmd(&leased, Some("lease_1"), TurnJobAction::Progress),
            1_200,
        );
        assert_eq!(
            progress.rejection,
            Some(TurnJobRejection::InvalidTransition)
        );
        let offer_again = offer(&leased, "lease_2", "turn_1");
        assert_eq!(
            offer_again.rejection,
            Some(TurnJobRejection::InvalidTransition)
        );
    }
}
