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

use crate::host_pressure::effective_capacity;
use crate::queue_reconcile::TASK_PROMPT_PREFIX;
use crate::state::{AppState, RunnerHandle, now_ms};

/// Number of active or dispatched-pending turns the hub mirrors for
/// `machine_id` (the expand-window read cache).
pub(crate) async fn active_turns_for_machine(state: &AppState, machine_id: &str) -> u32 {
    state
        .active_turns
        .read()
        .await
        .values()
        .filter(|turn| turn.machine_id.as_deref() == Some(machine_id))
        .count() as u32
}

/// Authoritative slot occupancy for `machine_id`: the ledger's in-flight job
/// count, floored by the in-memory mirror so a lost mirror write cannot
/// over-admit during the expand window. Falls back to the mirror when the
/// ledger query fails.
async fn busy_turns_for_machine(state: &AppState, machine_id: &str) -> u32 {
    let mirror = active_turns_for_machine(state, machine_id).await;
    match state
        .store
        .count_in_flight_turn_jobs_for_machine(machine_id)
        .await
    {
        Ok(ledger) => u32::try_from(ledger.max(0)).unwrap_or(u32::MAX).max(mirror),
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

    let mut attempted: HashSet<String> = HashSet::new();
    for job in jobs {
        if let Some(capacity) = base_capacity {
            let effective = effective_capacity(capacity, host_health.as_ref(), now_ms());
            let busy = busy_turns_for_machine(state, machine_id).await;
            if busy >= effective {
                break;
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
