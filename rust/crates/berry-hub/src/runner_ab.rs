//! Hub-side A/B runtime generations (`P12`, Berry 2.2 `2.2-W2-08`).
//!
//! A machine may briefly have three runner connections for the same machine:
//! the active generation, a candidate booting in the inactive disk slot, and
//! one or more draining generations finishing the turns they already hold.
//! This module owns the candidate/draining maps and the cutover state machine;
//! `ws_runner` delegates hello registration and disconnect cleanup here so the
//! large WebSocket routing module stays within its monolith cap.

use std::sync::Arc;
use std::time::Duration;

use berry_protocol::{RunnerHello, methods};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};

use crate::state::{AppState, RunnerHandle};
use crate::ws_util::notification;

/// Build the hub-side handle for a runner hello (`P12` adds slot/generation/role).
pub(crate) fn runner_handle_from_hello(
    conn_id: u64,
    hello: &RunnerHello,
    namespace: &str,
    out_tx: &mpsc::Sender<String>,
    relay_tx: &mpsc::Sender<String>,
    shutdown: &Arc<Notify>,
    role: &str,
) -> RunnerHandle {
    RunnerHandle {
        conn_id,
        connected_at_ms: crate::state::now_ms(),
        tx: out_tx.clone(),
        relay_tx: relay_tx.clone(),
        shutdown: shutdown.clone(),
        namespace: namespace.to_string(),
        agents: crate::availability::advertised_agents(hello.capabilities.as_ref()),
        keeps_turns: hello.active_turns.is_some(),
        relays: hello.relays_model_calls.unwrap_or(false),
        gateway_routes: hello
            .capabilities
            .as_ref()
            .is_some_and(|capabilities| capabilities.gateway_routes),
        local: crate::availability::advertised_local(hello.capabilities.as_ref()),
        steers: crate::availability::advertised_steer(hello.capabilities.as_ref()),
        awaits_prompt_receipt: crate::availability::advertised_prompt_receipt(
            hello.capabilities.as_ref(),
        ),
        max_concurrent_turns: hello
            .capabilities
            .as_ref()
            .and_then(|capabilities| capabilities.max_concurrent_turns)
            .filter(|limit| *limit > 0),
        host_health: hello
            .capabilities
            .as_ref()
            .and_then(|capabilities| capabilities.extra.get("hostHealth"))
            .and_then(|value| {
                crate::host_pressure::HostHealthSnapshot::from_json(value, crate::state::now_ms())
            }),
        steering_agents: crate::availability::advertised_steering_agents(
            hello.capabilities.as_ref(),
        ),
        relay_zstd: crate::availability::advertised_relay_zstd(hello.capabilities.as_ref()),
        separate_relay_ws: crate::availability::advertised_separate_relay_ws(
            hello.capabilities.as_ref(),
        ),
        build_sha256: crate::availability::advertised_build_sha256(hello.capabilities.as_ref()),
        slot: hello
            .slot
            .as_deref()
            .map(|slot| slot.trim().to_ascii_lowercase()),
        generation: hello.generation,
        role: role.to_string(),
    }
}

/// Register a `role=candidate` or `role=draining` hello. Returns `None` when
/// the hello is an ordinary active hello (caller proceeds with replacement),
/// otherwise `Some(accepted)` where `accepted=false` rejects the connection.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn handle_secondary_hello(
    state: &AppState,
    conn_id: u64,
    hello: &RunnerHello,
    namespace: &str,
    machine_id: &str,
    out_tx: &mpsc::Sender<String>,
    relay_tx: &mpsc::Sender<String>,
    shutdown: &Arc<Notify>,
) -> Option<bool> {
    let mut role = hello
        .role
        .as_deref()
        .map(|r| r.trim().to_ascii_lowercase())
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| "active".to_string());
    // A stale generation reconnecting with role=active (for example the old
    // active before it received `hub.drain`) must not displace the newer
    // active generation; demote it to draining.
    if role == "active"
        && let Some(generation) = hello.generation
        && generation > 0
    {
        let known = active_generation_of(state, machine_id).await;
        if known > generation {
            tracing::warn!(
                conn_id,
                machine_id = %machine_id,
                generation,
                active_generation = known,
                "stale active generation reconnected; treating as draining"
            );
            role = "draining".to_string();
        }
    }
    if role != "candidate" && role != "draining" {
        return None;
    }
    let handle =
        runner_handle_from_hello(conn_id, hello, namespace, out_tx, relay_tx, shutdown, &role);
    if role == "candidate" {
        let old_candidate = {
            let mut guard = state.candidate_runners.write().await;
            guard.insert(machine_id.to_string(), handle)
        };
        if let Some(old) = old_candidate
            && old.conn_id != conn_id
        {
            let replaced = notification(
                methods::HUB_ERROR,
                json!({
                    "code": "connection_replaced",
                    "message": "runner candidate connection replaced by a newer connection"
                }),
            );
            if let Ok(text) = serde_json::to_string(&replaced) {
                let _ = old.tx.try_send(text);
            }
            old.shutdown.notify_one();
        }
        tracing::info!(
            conn_id,
            machine_id = %machine_id,
            slot = ?hello.slot,
            generation = ?hello.generation,
            "A/B candidate connected; waiting for gateway configure ACK before cutover"
        );
        let state = state.clone();
        let mid = machine_id.to_string();
        tokio::spawn(async move {
            cutover_candidate(state, mid, conn_id).await;
        });
        return Some(true);
    }
    // role == "draining": older generation finishing in-flight turns.
    let generation = hello.generation.unwrap_or(0);
    let active_gen = active_generation_of(state, machine_id).await;
    if generation != 0 && active_gen != 0 && generation >= active_gen {
        tracing::warn!(
            conn_id,
            machine_id = %machine_id,
            generation,
            active_gen,
            "draining runner generation is not older than active generation; rejecting"
        );
        return Some(false);
    }
    {
        let mut guard = state.draining_runners.write().await;
        let list = guard.entry(machine_id.to_string()).or_default();
        list.retain(|h| h.conn_id != conn_id);
        list.push(handle);
    }
    if let Some(turns) = hello.active_turns.as_deref() {
        register_draining_turns(state, machine_id, conn_id, turns).await;
    }
    tracing::info!(
        conn_id,
        machine_id = %machine_id,
        slot = ?hello.slot,
        generation = ?hello.generation,
        "A/B draining generation reconnected"
    );
    Some(true)
}

/// Active generation for `machine_id`, reading from memory first and then the
/// machine row's persisted `metadata.activeGeneration`.
async fn active_generation_of(state: &AppState, machine_id: &str) -> u64 {
    if let Some(generation) = state
        .active_generations
        .read()
        .await
        .get(machine_id)
        .copied()
    {
        return generation;
    }
    let persisted = state
        .store
        .machine_active_generation(machine_id)
        .await
        .ok()
        .flatten()
        .unwrap_or(0);
    if persisted > 0 {
        state
            .active_generations
            .write()
            .await
            .insert(machine_id.to_string(), persisted);
    }
    persisted
}

/// Remove `conn_id` from the candidate/draining maps for `machine_id`.
pub(crate) async fn remove_secondary_conn(state: &AppState, machine_id: &str, conn_id: u64) {
    {
        let mut candidates = state.candidate_runners.write().await;
        if candidates
            .get(machine_id)
            .is_some_and(|handle| handle.conn_id == conn_id)
        {
            candidates.remove(machine_id);
        }
    }
    {
        let mut draining = state.draining_runners.write().await;
        if let Some(list) = draining.get_mut(machine_id) {
            list.retain(|handle| handle.conn_id != conn_id);
            if list.is_empty() {
                draining.remove(machine_id);
            }
        }
    }
}

/// Record the active turns a reconnecting draining generation reports so
/// control frames continue to be routed back to it after a hub restart.
async fn register_draining_turns(
    state: &AppState,
    machine_id: &str,
    conn_id: u64,
    turns: &[berry_protocol::RunnerActiveTurn],
) {
    let mut guard = state.active_turns.write().await;
    for turn in turns {
        guard
            .entry(turn.session_id.clone())
            .or_insert_with(|| crate::state::ActiveTurn {
                turn_id: Some(turn.turn_id.clone()),
                started_at_ms: turn.started_at_ms,
                waiting_since_ms: turn.started_at_ms,
                machine_id: Some(machine_id.to_string()),
                command_id: None,
                prompt_message_id: turn.prompt_message_id.clone(),
                started: true,
                conn_id: Some(conn_id),
            });
    }
}

pub(crate) fn send_runner_notification(handle: &RunnerHandle, method: &str, params: Value) {
    let frame = notification(method, params);
    if let Ok(text) = serde_json::to_string(&frame) {
        let _ = handle.tx.try_send(text);
    }
}

/// Cut a candidate over to active once it has passed the gateway-configure
/// ACK barrier (`P12`): old active becomes `draining`, candidate becomes
/// active. A failed configure/cutover leaves the old active untouched.
pub(crate) async fn cutover_candidate(state: AppState, machine_id: String, conn_id: u64) {
    let Some(candidate) = ({
        let guard = state.candidate_runners.read().await;
        guard
            .get(&machine_id)
            .filter(|handle| handle.conn_id == conn_id)
            .cloned()
    }) else {
        return;
    };
    let Some(slot) = candidate.slot.clone().filter(|slot| !slot.is_empty()) else {
        tracing::warn!(conn_id, machine_id = %machine_id, "candidate hello has no slot; cutover skipped");
        abort_candidate(&state, &machine_id, &candidate, "candidate_missing_slot").await;
        return;
    };
    let generation = candidate.generation.unwrap_or(0);
    if let Some(active) = state.runners.read().await.get(&machine_id).cloned()
        && let Some(active_gen) = active.generation
        && generation <= active_gen
    {
        tracing::warn!(
            conn_id,
            machine_id = %machine_id,
            generation,
            active_gen,
            "candidate generation is not newer than the active generation; cutover refused"
        );
        abort_candidate(
            &state,
            &machine_id,
            &candidate,
            "stale_candidate_generation",
        )
        .await;
        return;
    }
    // ACK gate: the candidate must have synchronously applied its first
    // gateway config (routes + keys) before any new traffic is routed to it.
    if candidate.gateway_routes
        && let Err(message) =
            crate::gateway_dispatch::configure_runtime(&state, &candidate, &machine_id).await
    {
        tracing::warn!(
            conn_id,
            machine_id = %machine_id,
            error = %message,
            "candidate gateway configure ACK failed; cutover aborted"
        );
        abort_candidate(
            &state,
            &machine_id,
            &candidate,
            "candidate_gateway_configure_failed",
        )
        .await;
        return;
    }
    match crate::state::runner_request(
        &state,
        &candidate,
        methods::HUB_CUTOVER,
        json!({ "slot": slot, "generation": generation }),
        Duration::from_secs(5),
    )
    .await
    {
        Ok(_) => {}
        Err(err) => {
            tracing::warn!(
                conn_id,
                machine_id = %machine_id,
                error = %err.message,
                "candidate did not accept hub.cutover; keeping current active"
            );
            abort_candidate(
                &state,
                &machine_id,
                &candidate,
                "candidate_cutover_rejected",
            )
            .await;
            return;
        }
    }
    // The candidate's slot-state/cutover accepted; swap the routing tables.
    {
        let mut candidates = state.candidate_runners.write().await;
        if candidates.get(&machine_id).map(|handle| handle.conn_id) != Some(conn_id) {
            return;
        }
        candidates.remove(&machine_id);
    }
    let mut new_active = candidate.clone();
    new_active.role = "active".to_string();
    let previous = {
        let mut runners = state.runners.write().await;
        runners.insert(machine_id.clone(), new_active.clone())
    };
    let mut previous_conn_id = None;
    if let Some(mut old) = previous
        && old.conn_id != conn_id
    {
        previous_conn_id = Some(old.conn_id);
        old.role = "draining".to_string();
        {
            let mut draining = state.draining_runners.write().await;
            let list = draining.entry(machine_id.clone()).or_default();
            list.retain(|handle| handle.conn_id != old.conn_id);
            list.push(old.clone());
        }
        send_runner_notification(
            &old,
            methods::HUB_DRAIN,
            json!({
                "reason": "runtime_upgraded",
                "successorGeneration": generation,
            }),
        );
        tracing::info!(
            machine_id = %machine_id,
            old_conn_id = old.conn_id,
            new_conn_id = conn_id,
            slot = %slot,
            generation,
            "A/B cutover: old generation moved to draining"
        );
    }
    state
        .active_generations
        .write()
        .await
        .insert(machine_id.clone(), generation);
    if let Err(err) = state
        .store
        .set_machine_active_generation(&machine_id, generation)
        .await
    {
        tracing::warn!(error = %err, machine_id = %machine_id, "failed to persist active generation");
    }
    if let Some(old_conn) = previous_conn_id {
        // PTYs cannot migrate across processes: terminate them with a clear
        // exit and let the page reattach to the new active generation.
        crate::terminal::cleanup_runner_terminals_for_upgrade(&state, old_conn);
    }
    // The candidate is active now: release any upgrade drain lease that was
    // holding new prompts for this machine.
    state.set_machine_draining(&machine_id, false);
    // Queued prompts for sessions without an active turn can go to the new
    // active generation now; sessions whose turn is still finishing on the
    // draining generation stay queued until that turn ends.
    {
        let flush_state = state.clone();
        let flush_machine = machine_id.clone();
        tokio::spawn(async move {
            let _gate = flush_state.queue_gate.lock().await;
            crate::queue::dispatch_machine_queues_locked(&flush_state, &flush_machine).await;
        });
    }
    crate::list_changes::note_machine(&state, &machine_id).await;
    tracing::info!(
        machine_id = %machine_id,
        slot = %slot,
        generation,
        "A/B cutover complete: candidate is the new active runner"
    );
    crate::gateway_dispatch::push_runtime_in_background(&state, &machine_id);
}

async fn abort_candidate(
    state: &AppState,
    machine_id: &str,
    candidate: &RunnerHandle,
    reason: &str,
) {
    {
        let mut guard = state.candidate_runners.write().await;
        if guard
            .get(machine_id)
            .is_some_and(|handle| handle.conn_id == candidate.conn_id)
        {
            guard.remove(machine_id);
        }
    }
    send_runner_notification(candidate, methods::HUB_DRAIN, json!({ "reason": reason }));
}

impl AppState {
    /// Find a live runner connection by its hub connection id across the
    /// active, candidate and draining generations (`P12`). Used by in-flight
    /// control routing: an approval/cancel/steer for a turn still running on
    /// a draining generation must reach that generation, not the new active.
    pub async fn runner_by_conn_id(&self, conn_id: u64) -> Option<RunnerHandle> {
        if let Some(handle) = self
            .runners
            .read()
            .await
            .values()
            .find(|handle| handle.conn_id == conn_id)
            .cloned()
        {
            return Some(handle);
        }
        if let Some(handle) = self
            .candidate_runners
            .read()
            .await
            .values()
            .find(|handle| handle.conn_id == conn_id)
            .cloned()
        {
            return Some(handle);
        }
        self.draining_runners
            .read()
            .await
            .values()
            .flat_map(|list| list.iter())
            .find(|handle| handle.conn_id == conn_id)
            .cloned()
    }

    /// Whether connection `conn_id` said hello and has not said yet that its
    /// offline spool is drained: what the runner did while the two were
    /// apart is still on its way, and the hub has not heard what became of
    /// the prompts it handed out before. Such a connection is handed no
    /// prompt until it does.
    pub fn is_replaying_spool(&self, conn_id: u64) -> bool {
        self.awaiting_spool_drain
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(&conn_id)
    }
}

/// If the active generation went away while an older generation is still
/// connected as `draining`, return that generation to active service instead
/// of marking the machine offline. Used on a candidate cutover whose B
/// crashed before its confirmation window (or any active disconnect with a
/// live draining fallback).
pub(crate) async fn try_failback(state: &AppState, machine_id: &str, dead_conn_id: u64) -> bool {
    let fallback = {
        let mut draining = state.draining_runners.write().await;
        let Some(list) = draining.get_mut(machine_id) else {
            return false;
        };
        let Some(index) = list
            .iter()
            .enumerate()
            .max_by_key(|(_, handle)| handle.generation.unwrap_or(0))
            .map(|(index, _)| index)
        else {
            draining.remove(machine_id);
            return false;
        };
        let mut handle = list.remove(index);
        if list.is_empty() {
            draining.remove(machine_id);
        }
        handle.role = "active".to_string();
        handle
    };
    let generation = fallback.generation.unwrap_or(0);
    {
        let _gate = state.queue_gate.lock().await;
        let mut cleared_sessions = Vec::new();
        {
            let mut active = state.active_turns.write().await;
            let remove: Vec<String> = active
                .iter()
                .filter(|(_, turn)| turn.conn_id == Some(dead_conn_id))
                .map(|(session_id, _)| session_id.clone())
                .collect();
            for session_id in remove {
                active.remove(&session_id);
                cleared_sessions.push(session_id);
            }
        }
        if !cleared_sessions.is_empty() {
            let mut stale = state.stale_turns.write().await;
            for session_id in &cleared_sessions {
                stale.remove(session_id);
            }
        }
    }
    {
        let mut runners = state.runners.write().await;
        runners.insert(machine_id.to_string(), fallback.clone());
    }
    if generation > 0 {
        state
            .active_generations
            .write()
            .await
            .insert(machine_id.to_string(), generation);
        let _ = state
            .store
            .set_machine_active_generation(machine_id, generation)
            .await;
    }
    send_runner_notification(&fallback, methods::HUB_RESUME, json!({}));
    crate::list_changes::note_machine(state, machine_id).await;
    tracing::warn!(
        machine_id = %machine_id,
        dead_conn_id,
        fallback_conn_id = fallback.conn_id,
        generation,
        "active generation disconnected; failed back to a live draining generation"
    );
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::RunnerHello;

    #[test]
    fn hello_maps_ab_identity_into_handle() {
        let hello: RunnerHello = serde_json::from_value(json!({
            "machineId": "m-1",
            "slot": "B",
            "generation": 3,
            "role": "candidate",
            "capabilities": {"gatewayRoutes": true, "acceptedReceipt": true}
        }))
        .unwrap();
        let tx = mpsc::channel(4).0;
        let relay = mpsc::channel(4).0;
        let shutdown = Arc::new(Notify::new());
        let handle =
            runner_handle_from_hello(7, &hello, "default", &tx, &relay, &shutdown, "candidate");
        assert_eq!(handle.conn_id, 7);
        assert_eq!(handle.slot.as_deref(), Some("b"));
        assert_eq!(handle.generation, Some(3));
        assert_eq!(handle.role, "candidate");
        assert!(handle.gateway_routes);
        assert!(handle.awaits_prompt_receipt);
    }
}
