//! Dual-write bridge between the hub's live turn lifecycle and the durable
//! `turn_jobs` ledger (`2.2-W1-03`).
//!
//! During the expand window the legacy `ActiveTurn` cache and durable
//! session queue still drive dispatch; every prompt enqueue, offer, start,
//! end, cancel and requeue is mirrored into the fenced ledger through the
//! pure reducer. Writes are best-effort here (a ledger failure is logged and
//! never drops a user prompt) until the switch-over makes the ledger the
//! single write authority.

use berry_protocol::{
    BlockedBy, TurnJob, TurnJobAction, TurnJobClass, TurnJobCommand, TurnJobDecision,
    TurnJobOutcome, TurnJobState,
};
use berry_store::StoreError;

use crate::queue_reconcile::TASK_PROMPT_PREFIX;
use crate::state::AppState;

/// Lease TTL for an in-flight job. Online machines renew in-flight leases on
/// every queue-reconciler pass (30s), so three periods of slack keep a live
/// lease fresh while an offline machine's lease expires visibly in `/metrics`.
const LEASE_TTL_MS: u64 = 90_000;

fn class_for_prompt(prompt_message_id: &str) -> TurnJobClass {
    if prompt_message_id.starts_with(TASK_PROMPT_PREFIX) {
        TurnJobClass::Background
    } else {
        TurnJobClass::Interactive
    }
}

fn command_for(job: &TurnJob, lease_id: Option<&str>, action: TurnJobAction) -> TurnJobCommand {
    TurnJobCommand {
        job_id: job.job_id.clone(),
        expected_revision: job.revision,
        expected_attempt: job.attempt,
        lease_id: lease_id.map(str::to_string),
        action,
    }
}

async fn ensure_queued(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
    command_id: Option<&str>,
    blocked_by: BlockedBy,
    now_ms: i64,
) -> Result<Option<TurnJob>, StoreError> {
    if let Some(mut existing) = state
        .store
        .find_turn_job_by_prompt(session_id, prompt_message_id)
        .await?
    {
        if existing.command_id.is_none()
            && let Some(command_id) = command_id.map(str::trim).filter(|id| !id.is_empty())
        {
            state
                .store
                .attach_turn_job_command(&existing.job_id, command_id)
                .await?;
            existing.command_id = Some(command_id.to_string());
        }
        return Ok(Some(existing));
    }
    let mut job = TurnJob::queued(
        state.gen_id("job"),
        session_id,
        Some(prompt_message_id.to_string()),
        class_for_prompt(prompt_message_id),
        now_ms,
        blocked_by,
    );
    if let Some(command_id) = command_id.map(str::trim).filter(|id| !id.is_empty()) {
        job = job.with_command_id(command_id);
    }
    match state.store.insert_turn_job(&job, now_ms).await {
        Ok(inserted) => Ok(Some(inserted)),
        Err(StoreError::Conflict(_)) => Ok(state
            .store
            .find_turn_job_by_prompt(session_id, prompt_message_id)
            .await?),
        Err(err) => Err(err),
    }
}

async fn find_for_event(
    state: &AppState,
    session_id: &str,
    turn_id: Option<&str>,
) -> Result<Option<TurnJob>, StoreError> {
    if let Some(turn_id) = turn_id
        && let Some(job) = state
            .store
            .find_turn_job_by_turn_id(session_id, turn_id)
            .await?
    {
        return Ok(Some(job));
    }
    state
        .store
        .find_in_flight_turn_job_for_session(session_id)
        .await
}

async fn apply_command(
    state: &AppState,
    label: &str,
    job: &TurnJob,
    lease_id: Option<&str>,
    action: TurnJobAction,
    now_ms: i64,
) -> Option<TurnJobDecision> {
    let command = command_for(job, lease_id, action);
    match state
        .store
        .apply_turn_job_command(&job.job_id, &command, now_ms)
        .await
    {
        Ok(decision) => {
            if decision.accepted {
                Some(decision)
            } else {
                tracing::debug!(
                    job_id = %job.job_id,
                    label,
                    rejection = ?decision.rejection,
                    "turn ledger command fenced out"
                );
                None
            }
        }
        Err(err) => {
            tracing::warn!(
                error = %err,
                job_id = %job.job_id,
                label,
                "turn ledger transition failed"
            );
            None
        }
    }
}

/// Create the queued ledger job for a prompt accepted by the hub (queued or
/// about to be offered directly). Idempotent on `(session_id, prompt message)`.
pub(crate) async fn enqueue_prompt_best_effort(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
    command_id: Option<&str>,
    blocked_by: BlockedBy,
    now_ms: i64,
) -> Option<TurnJob> {
    match ensure_queued(
        state,
        session_id,
        prompt_message_id,
        command_id,
        blocked_by,
        now_ms,
    )
    .await
    {
        Ok(job) => job,
        Err(err) => {
            tracing::warn!(error = %err, session_id, prompt_message_id, "turn ledger enqueue failed");
            None
        }
    }
}

/// Offer a queued prompt to a runner: Queued -> Leased under a fresh lease,
/// issuing `SendPrompt`. Returns the persisted job when the offer committed.
pub(crate) struct OfferPrompt<'a> {
    session_id: &'a str,
    prompt_message_id: &'a str,
    command_id: &'a str,
    turn_id: &'a str,
    lease_id: &'a str,
    conn_id: Option<u64>,
    blocked_by: BlockedBy,
    now_ms: i64,
}

pub(crate) async fn offer_prompt_best_effort(
    state: &AppState,
    offer: OfferPrompt<'_>,
) -> Option<TurnJob> {
    let OfferPrompt {
        session_id,
        prompt_message_id,
        command_id,
        turn_id,
        lease_id,
        conn_id,
        blocked_by,
        now_ms,
    } = offer;
    let job = match ensure_queued(
        state,
        session_id,
        prompt_message_id,
        Some(command_id),
        blocked_by,
        now_ms,
    )
    .await
    {
        Ok(Some(job)) => job,
        Ok(None) => return None,
        Err(err) => {
            tracing::warn!(error = %err, session_id, prompt_message_id, "turn ledger lookup before offer failed");
            return None;
        }
    };
    if job.state.is_terminal() || job.state.lease_id().is_some() {
        tracing::debug!(
            job_id = %job.job_id,
            phase = ?job.state,
            "turn ledger offer skipped: job is not queued"
        );
        return None;
    }
    let action = TurnJobAction::Offer {
        lease_id: lease_id.to_string(),
        turn_id: turn_id.to_string(),
        lease_ttl_ms: LEASE_TTL_MS,
        conn_id,
    };
    apply_command(state, "offer", &job, None, action, now_ms)
        .await
        .map(|decision| decision.job)
}

/// Queue-time helper for prompt intake: derives the wait reason from the
/// live session/machine state and creates the queued ledger job.
pub(crate) async fn enqueue_for_session(
    state: &AppState,
    session_id: &str,
    machine_id: Option<&str>,
    prompt_message_id: &str,
    command_id: &str,
    now_ms: i64,
) {
    let blocked_by = if crate::queue::active_turn(state, session_id).await.is_some()
        || has_in_flight_job(state, session_id).await
    {
        BlockedBy::SessionTurn
    } else if let Some(machine_id) = machine_id.map(str::trim).filter(|m| !m.is_empty()) {
        if state.runners.read().await.contains_key(machine_id) {
            if crate::machine_admission::machine_can_admit(state, machine_id).await {
                BlockedBy::PriorityWait
            } else if crate::machine_admission::capacity_under_pressure(state, machine_id).await {
                BlockedBy::MachinePressure
            } else {
                BlockedBy::MachineCapacity
            }
        } else {
            BlockedBy::RunnerOffline
        }
    } else {
        BlockedBy::RunnerOffline
    };
    enqueue_prompt_best_effort(
        state,
        session_id,
        prompt_message_id,
        Some(command_id),
        blocked_by,
        now_ms,
    )
    .await;
}

/// The session's in-flight ledger job, if any (leased, accepted, running or
/// cancelling). Used by admission/wait paths so the ledger's session
/// single-flight holds even when the legacy `active_turns` mirror has no
/// entry (for example before hydration after a hub restart).
pub(crate) async fn in_flight_job_for_session(
    state: &AppState,
    session_id: &str,
) -> Option<TurnJob> {
    match state
        .store
        .find_in_flight_turn_job_for_session(session_id)
        .await
    {
        Ok(job) => job,
        Err(err) => {
            tracing::warn!(
                error = %err,
                session_id,
                "turn ledger in-flight lookup for session failed"
            );
            None
        }
    }
}

/// Whether the session already has an in-flight ledger job.
pub(crate) async fn has_in_flight_job(state: &AppState, session_id: &str) -> bool {
    in_flight_job_for_session(state, session_id).await.is_some()
}

/// Make sure every durable queue head on `machine_id` has a queued ledger
/// job (backfilling rows created before the ledger existed or if a mirror
/// write was lost), and drop heads whose prompt an agent already took. The
/// scheduler then reads the ledger as its queue. Returns whether any queue
/// row was tidied.
pub(crate) async fn ensure_queued_for_machine_heads(state: &AppState, machine_id: &str) -> bool {
    let mut tidied = false;
    loop {
        let heads = match state
            .store
            .queued_prompt_heads_for_machine(machine_id)
            .await
        {
            Ok(heads) => heads,
            Err(err) => {
                tracing::warn!(error = %err, machine_id, "turn ledger queue head lookup failed");
                return tidied;
            }
        };
        let mut deleted_head = false;
        let now = crate::state::now_ms();
        for head in heads {
            match state
                .store
                .message_invoked(&head.session_id, &head.client_message_id)
                .await
            {
                Ok(true) => {
                    match state
                        .store
                        .delete_queued_prompt(&head.session_id, &head.client_message_id)
                        .await
                    {
                        Ok(true) => {
                            tracing::info!(
                                session_id = %head.session_id,
                                client_message_id = %head.client_message_id,
                                "a queued prompt an agent took already is not handed out again"
                            );
                            deleted_head = true;
                            tidied = true;
                        }
                        Ok(false) => {}
                        Err(err) => tracing::warn!(
                            error = %err,
                            session_id = %head.session_id,
                            client_message_id = %head.client_message_id,
                            "a queued prompt an agent took already could not be taken off the queue"
                        ),
                    }
                    continue;
                }
                Ok(false) => {}
                Err(err) => {
                    tracing::warn!(
                        error = %err,
                        session_id = %head.session_id,
                        client_message_id = %head.client_message_id,
                        "could not tell whether a queued prompt was taken already; nothing is handed out"
                    );
                    continue;
                }
            }
            enqueue_for_session(
                state,
                &head.session_id,
                Some(machine_id),
                &head.client_message_id,
                &head.command_id,
                now,
            )
            .await;
        }
        if !deleted_head {
            break;
        }
    }
    tidied
}

/// A runner's hello reported no turns at all (`activeTurns` absent): whatever
/// the ledger still held in flight for other connections on this machine is
/// gone with the runner. Close those jobs (the new connection's own freshly
/// dispatched jobs are kept) and run admission so the queue can move on.
pub(crate) async fn reconcile_hello_without_reported_turns(
    state: &AppState,
    machine_id: &str,
    conn_id: u64,
) {
    let _gate = state.queue_gate.lock().await;
    let draining_conns: std::collections::HashSet<u64> = state
        .draining_runners
        .read()
        .await
        .get(machine_id)
        .map(|list| list.iter().map(|handle| handle.conn_id).collect())
        .unwrap_or_default();
    let keep: std::collections::HashSet<String> = state
        .active_turns
        .read()
        .await
        .iter()
        .filter(|(_, turn)| {
            turn.conn_id == Some(conn_id)
                || turn
                    .conn_id
                    .is_some_and(|owner| draining_conns.contains(&owner))
        })
        .map(|(session_id, _)| session_id.clone())
        .collect();
    let jobs = match state
        .store
        .list_in_flight_turn_jobs_for_machine(machine_id)
        .await
    {
        Ok(jobs) => jobs,
        Err(err) => {
            tracing::warn!(
                error = %err,
                machine_id,
                "turn ledger in-flight lookup after hello failed"
            );
            return;
        }
    };
    let now = crate::state::now_ms();
    for job in jobs {
        if keep.contains(&job.session_id) {
            continue;
        }
        let lease_id = job.state.lease_id().map(str::to_string);
        apply_command(
            state,
            "hello:no-reported-turns",
            &job,
            lease_id.as_deref(),
            TurnJobAction::End {
                outcome: TurnJobOutcome::Interrupted,
                error_code: Some("runner_reconnect_unreported".to_string()),
            },
            now,
        )
        .await;
    }
    crate::machine_admission::schedule_machine_locked(state, machine_id).await;
}

/// Offer a directly dispatched prompt (generating a lease + using the hub
/// clock) without spreading ledger plumbing through the HTTP dispatch path.
pub(crate) async fn offer_direct(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
    command_id: &str,
    turn_id: &str,
    conn_id: u64,
    now_ms: i64,
) {
    let lease_id = state.gen_id("lease");
    offer_prompt_best_effort(
        state,
        OfferPrompt {
            session_id,
            prompt_message_id,
            command_id,
            turn_id,
            lease_id: &lease_id,
            conn_id: Some(conn_id),
            blocked_by: BlockedBy::PriorityWait,
            now_ms,
        },
    )
    .await;
}

/// Offer a queued prompt picked by the machine admission scheduler.
pub(crate) async fn offer_queued(
    state: &AppState,
    session_id: &str,
    item: &berry_store::QueuedPromptRow,
    turn_id: &str,
    conn_id: u64,
) {
    let lease_id = state.gen_id("lease");
    offer_prompt_best_effort(
        state,
        OfferPrompt {
            session_id,
            prompt_message_id: &item.client_message_id,
            command_id: &item.command_id,
            turn_id,
            lease_id: &lease_id,
            conn_id: Some(conn_id),
            blocked_by: BlockedBy::PriorityWait,
            now_ms: crate::state::now_ms(),
        },
    )
    .await;
}

/// Direct-dispatch send failure: close the offered job as cancelled.
pub(crate) async fn on_send_failed(state: &AppState, session_id: &str, turn_id: &str) {
    on_turn_ended_best_effort(
        state,
        session_id,
        Some(turn_id),
        "cancelled",
        Some("runner_unavailable"),
        crate::state::now_ms(),
    )
    .await;
}

/// Online cancel request for the in-flight turn (clock-stamped by the hub).
pub(crate) async fn on_cancel_requested(
    state: &AppState,
    session_id: &str,
    turn_id: Option<&str>,
    reason: Option<&str>,
) {
    on_cancel_requested_best_effort(state, session_id, turn_id, reason, crate::state::now_ms())
        .await;
}

/// Queued prompt cancelled (hub clock).
pub(crate) async fn on_prompt_cancelled(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
) {
    on_prompt_cancelled_best_effort(state, session_id, prompt_message_id, crate::state::now_ms())
        .await;
}

/// Prompt handed back to the queue (hub clock).
pub(crate) async fn on_prompt_requeued(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
) {
    on_prompt_requeued_best_effort(state, session_id, prompt_message_id, crate::state::now_ms())
        .await;
}

async fn current_conn_id_for_session(state: &AppState, session_id: &str) -> Option<u64> {
    // A session whose active turn is owned by a live draining generation
    // keeps that connection as its owner (`P12` affinity).
    if let Some(owner) = state
        .active_turns
        .read()
        .await
        .get(session_id)
        .and_then(|turn| turn.conn_id)
        && state.runner_by_conn_id(owner).await.is_some()
    {
        return Some(owner);
    }
    let machine_id = state
        .store
        .get_session(session_id)
        .await
        .ok()
        .flatten()
        .and_then(|session| session.machine_id)
        .filter(|machine| !machine.trim().is_empty())?;
    state
        .runners
        .read()
        .await
        .get(&machine_id)
        .map(|handle| handle.conn_id)
}

/// Extend an in-flight lease (and optionally adopt the runner connection now
/// serving the machine) without bumping revision. Best-effort, like the
/// surrounding expand-window hooks.
async fn renew_lease(
    state: &AppState,
    label: &str,
    job: &TurnJob,
    conn_id: Option<u64>,
    now_ms: i64,
) -> Option<TurnJob> {
    let lease_id = job.state.lease_id()?.to_string();
    apply_command(
        state,
        label,
        job,
        Some(&lease_id),
        TurnJobAction::Renew {
            lease_ttl_ms: LEASE_TTL_MS,
            conn_id,
        },
        now_ms,
    )
    .await
    .map(|decision| decision.job)
}

/// Periodic lease maintenance for online machines: renew every in-flight
/// lease so a live turn never shows as expired, adopting the current runner
/// connection (reconnect / P12 generation moves). A lease from an old
/// connection that already expired while still `leased`/`accepted` is closed
/// as `lease_expired` so it cannot block the session's single-flight forever.
pub async fn renew_online_machine_leases(state: &AppState) {
    // Every live generation connection of a machine: active plus the
    // candidate/draining generations. A lease owned by a live draining
    // connection must keep its original conn_id (it is finishing the turn),
    // while a lease whose connection vanished adopts the active generation.
    let mut machines: std::collections::HashMap<String, (u64, std::collections::HashSet<u64>)> =
        std::collections::HashMap::new();
    for (machine_id, handle) in state.runners.read().await.iter() {
        machines
            .entry(machine_id.clone())
            .or_insert_with(|| (handle.conn_id, std::collections::HashSet::new()))
            .1
            .insert(handle.conn_id);
    }
    for (machine_id, handle) in state.candidate_runners.read().await.iter() {
        if let Some((_, live)) = machines.get_mut(machine_id) {
            live.insert(handle.conn_id);
        }
    }
    for (machine_id, list) in state.draining_runners.read().await.iter() {
        if let Some((_, live)) = machines.get_mut(machine_id) {
            for handle in list {
                live.insert(handle.conn_id);
            }
        }
    }
    // The live in-flight turn mirror says which connection is actually
    // running a session's turn. After a hub restart connection ids are
    // renumbered, so the `conn_id` persisted in a `turn_jobs` row can be
    // stale (or even collide with a different new connection): the reported
    // draining owner from `runner.hello` is the truth for those turns.
    let turn_owners: std::collections::HashMap<String, (Option<String>, Option<u64>)> = state
        .active_turns
        .read()
        .await
        .iter()
        // A dispatch placeholder (`started == false`) is not a runner-reported
        // owner yet; only a started turn (turn.started or a hello's
        // activeTurns) is the live owner of its ledger job.
        .filter(|(_, turn)| turn.started)
        .map(|(session_id, turn)| (session_id.clone(), (turn.turn_id.clone(), turn.conn_id)))
        .collect();
    for (machine_id, (active_conn_id, live_conns)) in machines {
        let jobs = match state
            .store
            .list_in_flight_turn_jobs_for_machine(&machine_id)
            .await
        {
            Ok(jobs) => jobs,
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    machine_id,
                    "turn ledger in-flight lookup for lease renewal failed"
                );
                continue;
            }
        };
        let now = crate::state::now_ms();
        for job in jobs {
            let Some(lease_id) = job.state.lease_id().map(str::to_string) else {
                continue;
            };
            let expired = job.state.lease_expires_at_ms().is_some_and(|at| at < now);
            let lease_conn = job.state.lease_conn_id();
            // Keep a live draining/candidate owner bound to its lease; only
            // adopt the active generation when the lease has no live owner.
            let active_turn_owner = turn_owners
                .get(&job.session_id)
                .and_then(|(turn_id, conn)| {
                    let matches_turn = match (turn_id.as_deref(), job.turn_id.as_deref()) {
                        (Some(active), Some(job_turn)) => active == job_turn,
                        _ => false,
                    };
                    matches_turn.then_some(*conn).flatten()
                })
                .filter(|conn| live_conns.contains(conn));
            let owner_conn = match active_turn_owner {
                Some(current) => current,
                None => match lease_conn {
                    Some(current) if live_conns.contains(&current) => current,
                    _ => active_conn_id,
                },
            };
            // A turn whose live owner came back as draining/candidate keeps
            // its lease even when the persisted connection id went stale.
            let conn_matches = active_turn_owner.is_some()
                || lease_conn.is_none_or(|current| current == owner_conn);
            if expired
                && !conn_matches
                && matches!(
                    job.state,
                    TurnJobState::Leased { .. } | TurnJobState::Accepted { .. }
                )
            {
                apply_command(
                    state,
                    "lease:expire",
                    &job,
                    Some(&lease_id),
                    TurnJobAction::End {
                        outcome: TurnJobOutcome::Interrupted,
                        error_code: Some("lease_expired".to_string()),
                    },
                    now,
                )
                .await;
                continue;
            }
            apply_command(
                state,
                "lease:renew",
                &job,
                Some(&lease_id),
                TurnJobAction::Renew {
                    lease_ttl_ms: LEASE_TTL_MS,
                    conn_id: Some(owner_conn),
                },
                now,
            )
            .await;
        }
    }
}

/// A steer cancel was sent to the running turn: retire that turn's in-flight
/// ledger job as superseded before the steered prompt is offered for a fresh
/// turn (the session's single-flight key must be free).
pub(crate) async fn retire_steered_turn_job(state: &AppState, session_id: &str) {
    let job = match state
        .store
        .find_in_flight_turn_job_for_session(session_id)
        .await
    {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, session_id, "turn ledger in-flight lookup on steer failed");
            return;
        }
    };
    let lease_id = job.state.lease_id().map(str::to_string);
    apply_command(
        state,
        "steer:retire-old",
        &job,
        lease_id.as_deref(),
        TurnJobAction::End {
            outcome: TurnJobOutcome::Cancelled,
            error_code: Some("superseded".to_string()),
        },
        crate::state::now_ms(),
    )
    .await;
}

/// Offer a queued prompt that a fallback steer is dispatching directly for a
/// fresh turn.
pub(crate) async fn offer_steered_prompt(
    state: &AppState,
    session_id: &str,
    item: &berry_store::QueuedPromptRow,
    turn_id: &str,
    conn_id: u64,
) {
    offer_queued(state, session_id, item, turn_id, conn_id).await;
}

/// A live `hub.steer` injected a queued prompt into the running turn: it
/// never starts a turn of its own, so its queued ledger job closes as
/// completed (no own start clock) instead of lingering as a head that could
/// block the session's next dispatch.
pub(crate) async fn on_prompt_steered_into_turn(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
) {
    let job = match state
        .store
        .find_turn_job_by_prompt(session_id, prompt_message_id)
        .await
    {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, session_id, prompt_message_id, "turn ledger lookup on steer failed");
            return;
        }
    };
    if !job.state.is_queued() {
        return;
    }
    apply_command(
        state,
        "steer:absorbed",
        &job,
        None,
        TurnJobAction::End {
            outcome: TurnJobOutcome::Completed,
            error_code: Some("steered_into_active_turn".to_string()),
        },
        crate::state::now_ms(),
    )
    .await;
}

/// A matching `turn.started` was observed. If the offer hook was skipped
/// (for example a steered prompt or a replayed turn), queue+offer is created
/// first so the ledger still converges on `Running`.
pub(crate) async fn on_turn_started_best_effort(
    state: &AppState,
    session_id: &str,
    turn_id: Option<&str>,
    prompt_message_id: Option<&str>,
    started_at_ms: i64,
    owner_conn: Option<u64>,
) {
    let now = if started_at_ms > 0 {
        started_at_ms
    } else {
        crate::state::now_ms()
    };
    let conn_id = match owner_conn {
        Some(conn_id) => Some(conn_id),
        None => current_conn_id_for_session(state, session_id).await,
    };
    let mut found = None;
    if let Some(turn_id) = turn_id {
        match state
            .store
            .find_turn_job_by_turn_id(session_id, turn_id)
            .await
        {
            Ok(job) => found = job,
            Err(err) => {
                tracing::warn!(error = %err, session_id, "turn ledger lookup by turn failed");
                return;
            }
        }
    }
    if found.is_none()
        && let Some(prompt_message_id) = prompt_message_id
    {
        match state
            .store
            .find_turn_job_by_prompt(session_id, prompt_message_id)
            .await
        {
            Ok(job) => found = job,
            Err(err) => {
                tracing::warn!(error = %err, session_id, "turn ledger lookup by prompt failed");
                return;
            }
        }
    }
    if found.is_none() {
        match state
            .store
            .find_in_flight_turn_job_for_session(session_id)
            .await
        {
            Ok(job) => found = job,
            Err(err) => {
                tracing::warn!(error = %err, session_id, "turn ledger in-flight lookup failed");
                return;
            }
        }
    }
    let mut job = match found {
        Some(job) => job,
        None => {
            let Some(prompt_message_id) = prompt_message_id else {
                return;
            };
            let Some(created) = enqueue_prompt_best_effort(
                state,
                session_id,
                prompt_message_id,
                None,
                BlockedBy::PriorityWait,
                now,
            )
            .await
            else {
                return;
            };
            created
        }
    };
    if job.state.is_terminal() {
        return;
    }
    if job.state.is_queued() {
        let Some(turn_id) = turn_id else {
            return;
        };
        // A steered prompt starts a fresh turn while the old turn is still
        // in flight in the legacy hub; retire the old ledger job first so
        // the session single-flight key is free for the new offer.
        if let Ok(Some(old)) = state
            .store
            .find_in_flight_turn_job_for_session(session_id)
            .await
            && old.job_id != job.job_id
        {
            let old_lease = old.state.lease_id().map(str::to_string);
            apply_command(
                state,
                "start:supersede-old",
                &old,
                old_lease.as_deref(),
                TurnJobAction::End {
                    outcome: TurnJobOutcome::Cancelled,
                    error_code: Some("superseded".to_string()),
                },
                now,
            )
            .await;
        }
        let lease_id = state.gen_id("lease");
        let Some(decision) = apply_command(
            state,
            "start:offer",
            &job,
            None,
            TurnJobAction::Offer {
                lease_id,
                turn_id: turn_id.to_string(),
                lease_ttl_ms: LEASE_TTL_MS,
                conn_id,
            },
            now,
        )
        .await
        else {
            return;
        };
        job = decision.job;
    }
    if matches!(
        job.state,
        TurnJobState::Running { .. } | TurnJobState::Cancelling { .. }
    ) {
        renew_lease(state, "start:adopt", &job, conn_id, crate::state::now_ms()).await;
        return;
    }
    let Some(lease_id) = job.state.lease_id().map(str::to_string) else {
        return;
    };
    if let Some(decision) = apply_command(
        state,
        "start",
        &job,
        Some(&lease_id),
        TurnJobAction::Start,
        now,
    )
    .await
    {
        // Lease deadlines are hub-clock values; the runner's event timestamp
        // may be old or skewed, so renewal always uses the hub clock.
        renew_lease(
            state,
            "start:renew",
            &decision.job,
            conn_id,
            crate::state::now_ms(),
        )
        .await;
    }
}

fn outcome_from_wire(raw: &str) -> TurnJobOutcome {
    match raw {
        "completed" | "success" => TurnJobOutcome::Completed,
        "cancelled" | "canceled" => TurnJobOutcome::Cancelled,
        "interrupted" => TurnJobOutcome::Interrupted,
        "rejected" => TurnJobOutcome::Rejected,
        _ => TurnJobOutcome::Failed,
    }
}

/// A `turn.ended` (or hub-synthesized end) was observed: end the matching
/// in-flight job under its lease fence. First terminal wins; late replays
/// are dropped by the reducer.
pub(crate) async fn on_turn_ended_best_effort(
    state: &AppState,
    session_id: &str,
    turn_id: Option<&str>,
    outcome_raw: &str,
    error: Option<&str>,
    ended_at_ms: i64,
) {
    let now = if ended_at_ms > 0 {
        ended_at_ms
    } else {
        crate::state::now_ms()
    };
    let job = match find_for_event(state, session_id, turn_id).await {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, session_id, "turn ledger lookup on end failed");
            return;
        }
    };
    if job.state.is_terminal() {
        return;
    }
    if job.state.is_queued() {
        if matches!(outcome_from_wire(outcome_raw), TurnJobOutcome::Cancelled) {
            apply_command(
                state,
                "end:queued-cancel",
                &job,
                None,
                TurnJobAction::Cancel {
                    reason: Some("ended_before_offer".to_string()),
                },
                now,
            )
            .await;
        }
        return;
    }
    let outcome = outcome_from_wire(outcome_raw);
    let error_code = match outcome {
        TurnJobOutcome::Failed => Some(
            error
                .filter(|e| !e.trim().is_empty())
                .unwrap_or("turn_failed")
                .to_string(),
        ),
        _ => None,
    };
    let lease_id = job.state.lease_id().map(str::to_string);
    apply_command(
        state,
        "end",
        &job,
        lease_id.as_deref(),
        TurnJobAction::End {
            outcome,
            error_code,
        },
        now,
    )
    .await;
}

/// A cancellation was requested for the session's in-flight turn. Moves the
/// job to `Cancelling` and emits `SendCancel`; a queued job ends at once.
pub(crate) async fn on_cancel_requested_best_effort(
    state: &AppState,
    session_id: &str,
    turn_id: Option<&str>,
    reason: Option<&str>,
    now_ms: i64,
) {
    let job = match find_for_event(state, session_id, turn_id).await {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, session_id, "turn ledger lookup on cancel failed");
            return;
        }
    };
    if job.state.is_terminal() || matches!(job.state, TurnJobState::Cancelling { .. }) {
        return;
    }
    let lease_id = job.state.lease_id().map(str::to_string);
    apply_command(
        state,
        "cancel",
        &job,
        lease_id.as_deref(),
        TurnJobAction::Cancel {
            reason: reason.map(str::to_string),
        },
        now_ms,
    )
    .await;
}

/// A queued prompt was cancelled from the queue (by a person or a task).
pub(crate) async fn on_prompt_cancelled_best_effort(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
    now_ms: i64,
) {
    let job = match state
        .store
        .find_turn_job_by_prompt(session_id, prompt_message_id)
        .await
    {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, session_id, prompt_message_id, "turn ledger lookup on prompt cancel failed");
            return;
        }
    };
    if job.state.is_terminal() {
        return;
    }
    let lease_id = job.state.lease_id().map(str::to_string);
    apply_command(
        state,
        "cancel-prompt",
        &job,
        lease_id.as_deref(),
        TurnJobAction::Cancel {
            reason: Some("cancelled".to_string()),
        },
        now_ms,
    )
    .await;
}

/// A prompt was handed back to the durable queue without being taken by the
/// runner: Leased/Accepted -> Queued under the same attempt and turn id.
pub(crate) async fn on_prompt_requeued_best_effort(
    state: &AppState,
    session_id: &str,
    prompt_message_id: &str,
    now_ms: i64,
) {
    let job = match state
        .store
        .find_turn_job_by_prompt(session_id, prompt_message_id)
        .await
    {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, session_id, prompt_message_id, "turn ledger lookup on requeue failed");
            return;
        }
    };
    if !matches!(
        job.state,
        TurnJobState::Leased { .. } | TurnJobState::Accepted { .. }
    ) {
        return;
    }
    let lease_id = job.state.lease_id().map(str::to_string);
    apply_command(
        state,
        "requeue",
        &job,
        lease_id.as_deref(),
        TurnJobAction::Requeue {
            blocked_by: BlockedBy::RunnerOffline,
        },
        now_ms,
    )
    .await;
}

/// The runner's `accepted` receipt: the leased job is now `Accepted` under
/// the same lease. A late/duplicate receipt for a terminal or already
/// accepted job is ignored by the reducer fence.
pub(crate) async fn on_command_accepted(state: &AppState, command_id: &str) {
    let job = match state.store.find_turn_job_by_command_id(command_id).await {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, command_id, "turn ledger lookup by command failed");
            return;
        }
    };
    if !matches!(job.state, TurnJobState::Leased { .. }) {
        return;
    }
    let lease_id = job.state.lease_id().map(str::to_string);
    let now = crate::state::now_ms();
    if let Some(decision) = apply_command(
        state,
        "command:accepted",
        &job,
        lease_id.as_deref(),
        TurnJobAction::Accept,
        now,
    )
    .await
    {
        renew_lease(state, "command:accepted:renew", &decision.job, None, now).await;
    }
}

/// A runner answered a prompt it had already completed earlier (`duplicate`
/// receipt or an `applied` receipt on an unstarted placeholder): the ledger
/// job ends as cancelled with `duplicate_prompt`, freeing the session.
pub(crate) async fn on_command_duplicate(state: &AppState, command_id: &str) {
    let job = match state.store.find_turn_job_by_command_id(command_id).await {
        Ok(Some(job)) => job,
        Ok(None) => return,
        Err(err) => {
            tracing::warn!(error = %err, command_id, "turn ledger lookup for duplicate failed");
            return;
        }
    };
    if job.state.is_terminal() {
        return;
    }
    let lease_id = job.state.lease_id().map(str::to_string);
    let action = if job.state.is_queued() {
        TurnJobAction::Cancel {
            reason: Some("duplicate_prompt".to_string()),
        }
    } else {
        TurnJobAction::End {
            outcome: TurnJobOutcome::Cancelled,
            error_code: Some("duplicate_prompt".to_string()),
        }
    };
    apply_command(
        state,
        "command:duplicate",
        &job,
        lease_id.as_deref(),
        action,
        crate::state::now_ms(),
    )
    .await;
}
