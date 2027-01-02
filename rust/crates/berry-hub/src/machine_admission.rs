//! Machine-wide turn admission (hub-owned scheduler).
//!
//! A runner executes at most `capabilities.maxConcurrentTurns` turns at once.
//! When a runner advertises that capacity, the hub — which already owns the
//! durable per-session prompt queue — is the single admission authority for
//! the machine:
//!
//! * the durable `turn_jobs` ledger is the queue of record: [`schedule_machine_locked`]
//!   chooses the next head from [`Store::list_schedulable_turn_jobs_for_machine`]
//!   (interactive before scheduled task prompts, then FIFO by ledger sequence,
//!   one head per session, no second job while a session has one in flight)
//!   and counts occupied slots with [`Store::count_in_flight_turn_jobs_for_machine`];
//! * every queue head without a ledger row is backfilled first, so prompts
//!   queued before the ledger existed still become jobs;
//! * a prompt stays in `session_prompt_queue` (and its ledger job stays
//!   `queued`) while every effective slot is in use, with `prompt.wait_changed`
//!   reporting `machine_capacity` and busy/total;
//! * host pressure trims the effective capacity (`host_pressure`), and the
//!   runner's own semaphore is never asked to park admitted work.
//!
//! The legacy `active_turns` cache still mirrors dispatches for read paths,
//! so during the expand window slot occupancy takes the higher of the ledger
//! count and that mirror; if the ledger query itself fails the legacy queue
//! scheduler runs rather than leaving prompts stuck.
//!
//! A runner that does not advertise a capacity (an older build) keeps the
//! legacy behaviour: the hub dispatches without a machine-wide cap.

use std::collections::HashSet;

use berry_protocol::{TurnJob, TurnJobClass};

use crate::host_pressure::effective_capacity;
use crate::queue_reconcile::TASK_PROMPT_PREFIX;
use crate::state::{AppState, RunnerHandle, now_ms};

/// How long a background prompt may wait before aging out of its low priority
/// tier and being ordered by arrival alongside interactive prompts.
pub(crate) const BACKGROUND_AGING_MS: i64 = 60_000;
/// How long the last slot stays reserved for interactive prompts on a machine
/// with at least two effective slots before an unaged background prompt may
/// take it when no interactive prompt is waiting.
pub(crate) const BACKGROUND_RESERVE_GRACE_MS: i64 = 10_000;
/// Whether a turn/lease owned by `owner` counts toward the admission capacity
/// of `active_conn`. Legacy unscoped work (`None`) and work owned by the
/// active generation count; a draining generation's turns belong to the old
/// slot and do not consume the new active generation's slots (`P12`).
fn counts_toward_active_generation(owner: Option<u64>, active_conn: Option<u64>) -> bool {
    match active_conn {
        Some(conn_id) => owner.is_none_or(|owner| owner == conn_id),
        None => true,
    }
}

/// Number of active or dispatched-pending turns the hub mirrors for
/// `machine_id` (the expand-window read cache).
pub(crate) async fn active_turns_for_machine(state: &AppState, machine_id: &str) -> u32 {
    let active_conn = state
        .runners
        .read()
        .await
        .get(machine_id)
        .map(|handle| handle.conn_id);
    state
        .active_turns
        .read()
        .await
        .values()
        .filter(|turn| {
            turn.machine_id.as_deref() == Some(machine_id)
                && counts_toward_active_generation(turn.conn_id, active_conn)
        })
        .count() as u32
}

/// Authoritative slot occupancy for `machine_id`: the ledger's in-flight job
/// count, floored by the in-memory mirror so a lost mirror write cannot
/// over-admit during the expand window. Falls back to the mirror when the
/// ledger query fails.
async fn busy_turns_for_machine(state: &AppState, machine_id: &str) -> u32 {
    let mirror = active_turns_for_machine(state, machine_id).await;
    let active_conn = state
        .runners
        .read()
        .await
        .get(machine_id)
        .map(|handle| handle.conn_id);
    match state
        .store
        .list_in_flight_turn_jobs_for_machine(machine_id)
        .await
    {
        Ok(jobs) => {
            // Only jobs owned by the active generation (or legacy unscoped
            // jobs) count toward its capacity; a draining generation's job
            // belongs to the old slot and must not block new turns on B.
            let ledger = jobs
                .iter()
                .filter(|job| {
                    counts_toward_active_generation(job.state.lease_conn_id(), active_conn)
                })
                .count();
            u32::try_from(ledger).unwrap_or(u32::MAX).max(mirror)
        }
        Err(err) => {
            tracing::warn!(
                error = %err,
                machine_id,
                "turn ledger in-flight count failed; using active-turn mirror"
            );
            mirror
        }
    }
}

/// The runner's advertised slot count and its latest host-health snapshot,
/// when the online runner advertises a turn limit.
async fn advertised_capacity(
    state: &AppState,
    machine_id: &str,
) -> Option<(u32, Option<crate::host_pressure::HostHealthSnapshot>)> {
    let runners = state.runners.read().await;
    let handle = runners.get(machine_id)?;
    Some((handle.max_concurrent_turns?, handle.host_health))
}

/// Whether host pressure is currently trimming the machine's capacity.
pub(crate) async fn capacity_under_pressure(state: &AppState, machine_id: &str) -> bool {
    match advertised_capacity(state, machine_id).await {
        Some((base, Some(health))) => effective_capacity(base, Some(&health), now_ms()) < base,
        _ => false,
    }
}

/// `(busy, capacity)` when the online runner on `machine_id` advertises a
/// turn limit; `None` for an offline runner or an older unlimited runner.
/// `capacity` is the pressure-aware effective capacity shown to waiters, and
/// `busy` is clamped to it so a waiter never reads "16 of 15".
pub(crate) async fn capacity_snapshot(state: &AppState, machine_id: &str) -> Option<(u32, u32)> {
    let (base, health) = advertised_capacity(state, machine_id).await?;
    let capacity = effective_capacity(base, health.as_ref(), now_ms());
    let busy = busy_turns_for_machine(state, machine_id).await;
    Some((busy.min(capacity), capacity))
}

/// Whether the machine has a free turn slot right now. True when no capacity
/// is known (legacy runner or unlimited runner).
pub(crate) async fn machine_can_admit(state: &AppState, machine_id: &str) -> bool {
    match capacity_snapshot(state, machine_id).await {
        Some((busy, capacity)) => busy < capacity,
        None => true,
    }
}

/// Class-aware direct admission: interactive prompts may use any free slot,
/// while a freshly posted background prompt may not take the last slot of a
/// multi-slot machine — that slot is reserved for interactive prompts (the
/// queued path applies aging/grace through `background_may_take_reserved_slot`).
pub(crate) async fn machine_can_admit_prompt(
    state: &AppState,
    machine_id: &str,
    client_message_id: Option<&str>,
) -> bool {
    let background = client_message_id.is_some_and(|id| id.starts_with(TASK_PROMPT_PREFIX));
    match capacity_snapshot(state, machine_id).await {
        Some((busy, capacity)) => {
            busy < capacity && !(background && capacity >= 2 && busy + 1 >= capacity)
        }
        None => true,
    }
}

/// A host-health change can free slots (pressure eased) or take them away
/// (pressure rose): re-run admission and refresh the wait states the machine's
/// queued sessions show. Called on `runner.heartbeat` after the handle's
/// snapshot was updated.
pub(crate) async fn reschedule_after_host_health_change(state: &AppState, machine_id: &str) {
    {
        let _gate = state.queue_gate.lock().await;
        schedule_machine_locked(state, machine_id).await;
    }
    crate::queue_wait::spawn_prompt_wait_sync_for_machine(state, machine_id.to_string());
}

fn is_background(row: &berry_store::QueuedPromptRow) -> bool {
    row.client_message_id.starts_with(TASK_PROMPT_PREFIX)
}

/// Order schedulable ledger jobs for admission: aged background jobs first,
/// interactive jobs next, fresh background jobs last; inside a tier, oldest
/// `queued_at_ms` first (stable over the ledger's `job_seq` order on ties).
pub(crate) fn order_jobs_for_admission(jobs: Vec<TurnJob>, now_ms: i64) -> Vec<TurnJob> {
    let mut ordered = jobs;
    ordered.sort_by_key(|job| {
        let background = job.class == TurnJobClass::Background;
        let aged = background && now_ms.saturating_sub(job.queued_at_ms) >= BACKGROUND_AGING_MS;
        let tier = if aged {
            0
        } else if background {
            2
        } else {
            1
        };
        (tier, job.queued_at_ms)
    });
    ordered
}

/// Whether this background job may take the last reserved slot right now.
/// It may when it has aged out of its tier, or when no interactive job is
/// queued for the machine and the short reserve grace has elapsed.
pub(crate) fn background_may_take_reserved_slot(
    job: &TurnJob,
    jobs: &[TurnJob],
    now_ms: i64,
) -> bool {
    let waited = now_ms.saturating_sub(job.queued_at_ms).max(0);
    if waited >= BACKGROUND_AGING_MS {
        return true;
    }
    let interactive_pending = jobs
        .iter()
        .any(|other| other.class == TurnJobClass::Interactive && other.state.is_queued());
    !interactive_pending && waited >= BACKGROUND_RESERVE_GRACE_MS
}

/// Dispatch as many of the queued heads on `machine_id` as its free slots allow.
///
/// Caller holds `queue_gate`. Tries each eligible ledger head at most once per
/// call; a session whose head could not be dispatched now (e.g. its model is
/// not reachable, or its durable queue row moved) does not block the other
/// sessions on the machine.
pub(crate) async fn schedule_machine_locked(state: &AppState, machine_id: &str) {
    let handle = {
        let runners = state.runners.read().await;
        match runners.get(machine_id) {
            Some(handle) => handle.clone(),
            None => return,
        }
    };
    // Spool replay / drain readiness is checked per prompt by
    // `dispatch_session_head_locked` after its already-invoked cleanup, so a
    // queue row for a prompt the agent did take is still tidied here while
    // the connection is settling; no new prompt is sent before it is ready.
    let base_capacity = handle.max_concurrent_turns;
    let host_health = handle.host_health;

    let mut touched = crate::turn_ledger::ensure_queued_for_machine_heads(state, machine_id).await;
    let jobs = match state
        .store
        .list_schedulable_turn_jobs_for_machine(machine_id)
        .await
    {
        Ok(jobs) => jobs,
        Err(err) => {
            tracing::warn!(
                error = %err,
                machine_id,
                "turn ledger schedulable lookup failed; falling back to legacy queue heads"
            );
            schedule_machine_legacy_locked(state, machine_id, &handle).await;
            return;
        }
    };
    let now = now_ms();
    let jobs = order_jobs_for_admission(jobs, now);

    let mut attempted: HashSet<String> = HashSet::new();
    for job in &jobs {
        if let Some(capacity) = base_capacity {
            let effective = effective_capacity(capacity, host_health.as_ref(), now);
            let busy = busy_turns_for_machine(state, machine_id).await;
            if busy >= effective {
                break;
            }
            // Reserve the last slot of a multi-slot machine for interactive
            // prompts: background work only takes it after aging out, or
            // after a short grace with no interactive prompt waiting.
            if effective >= 2
                && busy + 1 >= effective
                && job.class == TurnJobClass::Background
                && !background_may_take_reserved_slot(job, &jobs, now)
            {
                continue;
            }
        }
        if attempted.contains(&job.session_id) {
            continue;
        }
        let Some(expected) = job.prompt_message_id.as_deref() else {
            continue;
        };
        attempted.insert(job.session_id.clone());
        touched = true;
        crate::queue::dispatch_session_head_locked(state, &job.session_id, Some(expected)).await;
    }

    if touched {
        // Other sessions' queued heads may now be behind a full machine
        // (machine_capacity) or in front of a free slot (dispatching).
        crate::queue_wait::spawn_prompt_wait_sync_for_machine(state, machine_id.to_string());
    }
}

/// Legacy scheduler retained as an availability fallback only when the ledger
/// cannot be queried at all (for example during a rolling schema rollout).
async fn schedule_machine_legacy_locked(state: &AppState, machine_id: &str, handle: &RunnerHandle) {
    let capacity = handle.max_concurrent_turns;
    let mut attempted: HashSet<String> = HashSet::new();
    let mut touched = false;
    loop {
        if let Some(capacity) = capacity {
            let busy = active_turns_for_machine(state, machine_id).await;
            if busy >= capacity {
                break;
            }
        }
        let heads = match state
            .store
            .queued_prompt_heads_for_machine(machine_id)
            .await
        {
            Ok(heads) => heads,
            Err(err) => {
                tracing::warn!(error = %err, machine_id, "machine admission: queue head lookup failed");
                break;
            }
        };
        let active_sessions: HashSet<String> =
            state.active_turns.read().await.keys().cloned().collect();
        let mut candidates: Vec<_> = heads
            .into_iter()
            .filter(|head| {
                !attempted.contains(&head.session_id) && !active_sessions.contains(&head.session_id)
            })
            .collect();
        if candidates.is_empty() {
            break;
        }
        candidates.sort_by_key(|row| (is_background(row), row.queue_id));
        let Some(next) = candidates.into_iter().next() else {
            break;
        };
        let session_id = next.session_id.clone();
        attempted.insert(session_id.clone());
        touched = true;
        crate::queue::dispatch_session_head_locked(state, &session_id, None).await;
    }
    if touched {
        crate::queue_wait::spawn_prompt_wait_sync_for_machine(state, machine_id.to_string());
    }
}

/// Refresh the wait state of the machine's queued sessions after something
/// other than the queue scheduler changed its slot usage (e.g. a direct
/// prompt took the last free slot on a turn end).
pub(crate) fn note_machine_slot_changed(state: &AppState, machine_id: &str) {
    crate::queue_wait::spawn_prompt_wait_sync_for_machine(state, machine_id.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::BlockedBy;

    fn job(id: &str, class: TurnJobClass, queued_at_ms: i64) -> TurnJob {
        TurnJob::queued(
            id,
            "sess",
            Some(format!("msg_{id}")),
            class,
            queued_at_ms,
            BlockedBy::PriorityWait,
        )
    }

    #[test]
    fn aged_background_jobs_move_ahead_of_interactive_then_fresh_background() {
        let now = 100_000;
        let jobs = vec![
            job("fresh_bg", TurnJobClass::Background, 50_000),
            job("interactive", TurnJobClass::Interactive, 10_000),
            job("aged_bg", TurnJobClass::Background, 0),
            job("interactive_late", TurnJobClass::Interactive, 15_000),
        ];
        let ordered = order_jobs_for_admission(jobs, now);
        let ids: Vec<&str> = ordered.iter().map(|job| job.job_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["aged_bg", "interactive", "interactive_late", "fresh_bg"]
        );
    }

    #[test]
    fn admission_order_is_stable_for_same_timestamp() {
        let now = 1_000;
        let jobs = vec![
            job("first", TurnJobClass::Interactive, 500),
            job("second", TurnJobClass::Interactive, 500),
        ];
        let ordered = order_jobs_for_admission(jobs, now);
        let ids: Vec<&str> = ordered.iter().map(|job| job.job_id.as_str()).collect();
        assert_eq!(ids, vec!["first", "second"]);
    }

    #[test]
    fn reserved_last_slot_waits_for_interactive_then_grace_or_aging() {
        let background = job("bg", TurnJobClass::Background, 50_000);
        let interactive = job("ui", TurnJobClass::Interactive, 60_000);
        let jobs = vec![background.clone(), interactive];
        // 5s waited, interactive pending: reserved.
        assert!(!background_may_take_reserved_slot(
            &background,
            &jobs,
            55_000
        ));
        // 15s waited, still interactive pending: still reserved until aging.
        assert!(!background_may_take_reserved_slot(
            &background,
            &jobs,
            65_000
        ));
        // No interactive pending: grace has elapsed, it may take the slot.
        assert!(background_may_take_reserved_slot(
            &background,
            std::slice::from_ref(&background),
            65_000
        ));
        // Grace has not elapsed yet with nobody waiting.
        assert!(!background_may_take_reserved_slot(
            &background,
            std::slice::from_ref(&background),
            55_000
        ));
        // Aged out: promoted regardless of pending interactive.
        assert!(background_may_take_reserved_slot(
            &background,
            &jobs,
            50_000 + BACKGROUND_AGING_MS
        ));
    }
}

#[cfg(test)]
mod generation_capacity_tests {
    use super::counts_toward_active_generation;

    #[test]
    fn draining_generation_turns_do_not_count_against_the_new_active_slots() {
        assert!(counts_toward_active_generation(Some(5), Some(5)));
        assert!(!counts_toward_active_generation(Some(4), Some(5)));
        assert!(counts_toward_active_generation(None, Some(5)));
        assert!(counts_toward_active_generation(Some(4), None));
    }
}
