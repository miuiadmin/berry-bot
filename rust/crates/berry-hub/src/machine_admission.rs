//! Machine-wide turn admission (hub-owned scheduler).
//!
//! A runner executes at most `capabilities.maxConcurrentTurns` turns at once.
//! When a runner advertises that capacity, the hub — which already owns the
//! durable per-session prompt queue — is the single admission authority for
//! the machine:
//!
//! * a prompt stays in `session_prompt_queue` while every slot is in use
//!   (`prompt.wait_changed` says `machine_capacity`, with busy/total);
//! * when a slot frees, [`schedule_machine_locked`] chooses one head prompt
//!   across the machine's sessions — interactive prompts before scheduled
//!   task prompts, then oldest first — and dispatches it;
//! * the runner never parks an admitted prompt behind its private semaphore
//!   for minutes: the hub does not hand over a prompt without a free slot.
//!
//! A runner that does not advertise a capacity (an older build) keeps the
//! legacy behaviour: the hub dispatches without a machine-wide cap.
//!
//! Every function here is called with `AppState::queue_gate` held; it never
//! locks that gate itself.

use std::collections::HashSet;

use crate::host_pressure::effective_capacity;
use crate::queue_reconcile::TASK_PROMPT_PREFIX;
use crate::state::{AppState, now_ms};

/// Number of active or dispatched-pending turns the hub holds on `machine_id`.
pub(crate) async fn active_turns_for_machine(state: &AppState, machine_id: &str) -> u32 {
    state
        .active_turns
        .read()
        .await
        .values()
        .filter(|turn| turn.machine_id.as_deref() == Some(machine_id))
        .count() as u32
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
    let busy = active_turns_for_machine(state, machine_id).await;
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
/// Caller holds `queue_gate`. Tries each session at most once per call; a
/// session whose head could not be dispatched now (e.g. its model is not
/// reachable) does not block the other sessions on the machine.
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
    let mut attempted: HashSet<String> = HashSet::new();
    let mut touched = false;

    loop {
        if let Some(capacity) = base_capacity {
            let effective = effective_capacity(capacity, host_health.as_ref(), now_ms());
            let busy = active_turns_for_machine(state, machine_id).await;
            if busy >= effective {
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
        // Interactive prompts first, scheduled task prompts behind them;
        // inside a class the durable queue order (oldest head first).
        candidates.sort_by_key(|row| (is_background(row), row.queue_id));
        let Some(next) = candidates.into_iter().next() else {
            break;
        };
        let session_id = next.session_id.clone();
        attempted.insert(session_id.clone());
        touched = true;
        crate::queue::dispatch_session_head_locked(state, &session_id).await;
    }

    if touched {
        // Other sessions' queued heads may now be behind a full machine
        // (machine_capacity) or in front of a free slot (dispatching).
        crate::queue_wait::spawn_prompt_wait_sync_for_machine(state, machine_id.to_string());
    }
}

/// Refresh the wait state of the machine's queued sessions after something
/// other than the queue scheduler changed its slot usage (e.g. a direct
/// prompt took the last free slot on a turn end).
pub(crate) fn note_machine_slot_changed(state: &AppState, machine_id: &str) {
    crate::queue_wait::spawn_prompt_wait_sync_for_machine(state, machine_id.to_string());
}
