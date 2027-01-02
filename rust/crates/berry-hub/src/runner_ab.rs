//! Hub-side A/B runtime generations (`P12`, Berry 2.2 `2.2-W2-08`).
//!
//! A machine may briefly have three runner connections for the same machine:
//! the active generation, a candidate booting in the inactive disk slot, and
//! one or more draining generations finishing the turns they already hold.
//! This module owns the candidate/draining maps and the cutover state machine;
//! `ws_runner` delegates hello registration and disconnect cleanup here so the
//! large WebSocket routing module stays within its monolith cap.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use berry_protocol::{RunnerHello, methods};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};

use crate::state::{ActiveTurn, AppState, RunnerHandle, now_ms};
use crate::ws_util::notification;

/// Maximum number of older generations kept as `draining` for one machine
/// (§9.4 contract 1): at most two generations are ever finishing turns.
pub const MAX_DRAINING_GENERATIONS: usize = 2;

/// Capability-extra key a runner sets when the shim rolled an unconfirmed
/// candidate back and restarted the previous good slot (`P12` auto-rollback
/// coordination). Its value is the generation that was rolled back from.
pub const ROLLBACK_FROM_CAPABILITY: &str = "rollbackFromGeneration";

/// Policy decision for a pending cutover that is waiting for the retiring
/// active generation to finish its in-flight turns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrainWaitDecision {
    /// In-flight turns remain and the drain budget has not expired yet.
    Wait,
    /// No in-flight turn remains: cut over now.
    Cutover,
    /// The drain budget expired (or its lease was released) with turns still
    /// running: cut over anyway and let the old generation finish in draining.
    ForceCutover,
}

/// Decide what a drain-aware cutover wait does at `now_ms` with
/// `inflight_turns` still owned by the retiring active connection.
pub fn decide_drain_wait(now_ms: i64, deadline_ms: i64, inflight_turns: u32) -> DrainWaitDecision {
    if inflight_turns == 0 {
        DrainWaitDecision::Cutover
    } else if now_ms >= deadline_ms {
        DrainWaitDecision::ForceCutover
    } else {
        DrainWaitDecision::Wait
    }
}

/// Count the active turns owned by one connection (a draining generation's
/// remaining in-flight work).
pub fn inflight_turns_for_conn(turns: &HashMap<String, ActiveTurn>, conn_id: u64) -> u32 {
    turns
        .values()
        .filter(|turn| turn.conn_id == Some(conn_id))
        .count() as u32
}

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
    let rollback_from = rollback_from_generation(hello);
    let generation = hello.generation.unwrap_or(0);
    // A shim rollback restored the previous good slot and reports which
    // unconfirmed generation it rolled back from. Accept that generation as
    // active again instead of demoting it as a stale connection: the newer
    // active never became healthy, so its generation is no longer the truth.
    if role != "candidate"
        && generation > 0
        && rollback_from.is_some_and(|from| from >= generation && from > 0)
    {
        return accept_rollback_active(
            state, conn_id, hello, namespace, machine_id, out_tx, relay_tx, shutdown, &role,
        )
        .await;
    }
    // A stale generation reconnecting with role=active (for example the old
    // active before it received `hub.drain`) must not displace the newer
    // active generation; demote it to draining.
    if role == "active" && generation > 0 {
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
        if list.len() > MAX_DRAINING_GENERATIONS {
            // §9.4: at most two draining generations. Prefer keeping the
            // newer generation and the freshest connection.
            if let Some((index, _)) = list
                .iter()
                .enumerate()
                .min_by_key(|(_, h)| (h.generation.unwrap_or(0), h.connected_at_ms))
            {
                let evicted = list.remove(index);
                let replaced = notification(
                    methods::HUB_ERROR,
                    json!({
                        "code": "connection_replaced",
                        "message": "draining generation replaced; at most two draining generations are kept"
                    }),
                );
                if let Ok(text) = serde_json::to_string(&replaced) {
                    let _ = evicted.tx.try_send(text);
                }
                evicted.shutdown.notify_one();
            }
        }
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

/// The generation a rollback-aware hello claims its shim rolled back from.
pub fn rollback_from_generation(hello: &RunnerHello) -> Option<u64> {
    hello
        .capabilities
        .as_ref()
        .and_then(|capabilities| capabilities.extra.get(ROLLBACK_FROM_CAPABILITY))
        .and_then(Value::as_u64)
        .filter(|from| *from > 0)
}

/// Handle a hello from a connection whose shim rolled an unconfirmed
/// candidate back to the previous good slot. The connection becomes active
/// again (a runner that survived the drain is told `hub.resume`); any stale
/// candidate is retired and the persisted active generation follows it down.
#[allow(clippy::too_many_arguments)]
async fn accept_rollback_active(
    state: &AppState,
    conn_id: u64,
    hello: &RunnerHello,
    namespace: &str,
    machine_id: &str,
    out_tx: &mpsc::Sender<String>,
    relay_tx: &mpsc::Sender<String>,
    shutdown: &Arc<Notify>,
    incoming_role: &str,
) -> Option<bool> {
    let generation = hello.generation.unwrap_or(0);
    let handle = runner_handle_from_hello(
        conn_id, hello, namespace, out_tx, relay_tx, shutdown, "active",
    );
    if let Some(candidate) = state.candidate_runners.write().await.remove(machine_id) {
        send_runner_notification(
            &candidate,
            methods::HUB_DRAIN,
            json!({ "reason": "candidate_rolled_back" }),
        );
    }
    {
        let mut draining = state.draining_runners.write().await;
        if let Some(list) = draining.get_mut(machine_id) {
            if let Some(index) = list.iter().position(|h| h.conn_id == conn_id) {
                list.remove(index);
            }
            if let Some(index) = list
                .iter()
                .position(|h| h.generation == Some(generation) && h.conn_id != conn_id)
            {
                let old = list.remove(index);
                let replaced = notification(
                    methods::HUB_ERROR,
                    json!({
                        "code": "connection_replaced",
                        "message": "rolled-back generation reconnected on a newer connection"
                    }),
                );
                if let Ok(text) = serde_json::to_string(&replaced) {
                    let _ = old.tx.try_send(text);
                }
                old.shutdown.notify_one();
            }
            if list.is_empty() {
                draining.remove(machine_id);
            }
        }
    }
    if generation > 0 {
        state
            .active_generations
            .write()
            .await
            .insert(machine_id.to_string(), generation);
        if let Err(err) = state
            .store
            .set_machine_active_generation(machine_id, generation)
            .await
        {
            tracing::warn!(
                error = %err,
                machine_id = %machine_id,
                generation,
                "failed to persist rolled-back active generation"
            );
        }
    }
    if incoming_role == "draining" {
        // The process is still draining; tell it to return to active service
        // before the active registration path takes over its turn.
        send_runner_notification(&handle, methods::HUB_RESUME, json!({}));
    }
    tracing::warn!(
        conn_id,
        machine_id = %machine_id,
        slot = ?hello.slot,
        generation,
        rollback_from = ?rollback_from_generation(hello),
        incoming_role,
        "A/B shim rollback accepted: previous good generation restored to active"
    );
    None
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
    let mut removed_candidate = false;
    {
        let mut candidates = state.candidate_runners.write().await;
        if candidates
            .get(machine_id)
            .is_some_and(|handle| handle.conn_id == conn_id)
        {
            candidates.remove(machine_id);
            removed_candidate = true;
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
    if removed_candidate {
        // A candidate that went away before cutover never took over: release
        // any drain lease it was holding prompts behind and let the old
        // active generation take queued work again.
        release_machine_drain_and_flush(state, machine_id).await;
    }
}

/// Release a `drain` upgrade hold for `machine_id` and reschedule its queued
/// prompts. No-op when the machine holds no drain lease.
pub(crate) async fn release_machine_drain_and_flush(state: &AppState, machine_id: &str) {
    if !state.is_machine_draining(machine_id) {
        return;
    }
    state.set_machine_draining(machine_id, false);
    let flush_state = state.clone();
    let flush_machine = machine_id.to_string();
    tokio::spawn(async move {
        let _gate = flush_state.queue_gate.lock().await;
        crate::queue::dispatch_machine_queues_locked(&flush_state, &flush_machine).await;
    });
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
        if let Some(existing) = guard.get_mut(&turn.session_id) {
            // The draining generation is the owner of the turn it reports:
            // keep a placeholder/hub-restored entry pointed at the live
            // connection so approvals and cancels continue to reach it.
            if existing.turn_id.is_none()
                || existing.turn_id.as_deref() == Some(turn.turn_id.as_str())
            {
                existing.conn_id = Some(conn_id);
                existing.machine_id = Some(machine_id.to_string());
                existing.started = true;
                if let Some(prompt) = &turn.prompt_message_id {
                    existing.prompt_message_id = Some(prompt.clone());
                }
            }
            continue;
        }
        guard.insert(
            turn.session_id.clone(),
            crate::state::ActiveTurn {
                turn_id: Some(turn.turn_id.clone()),
                started_at_ms: turn.started_at_ms,
                waiting_since_ms: turn.started_at_ms,
                machine_id: Some(machine_id.to_string()),
                command_id: None,
                prompt_message_id: turn.prompt_message_id.clone(),
                started: true,
                conn_id: Some(conn_id),
            },
        );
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
    // Drain-aware cutover (`mode=drain`): the hub holds new prompts behind a
    // bounded drain lease and waits for the retiring active generation to
    // finish its in-flight turns before switching. Once the drain budget is
    // spent (or the lease was released) the cutover is forced: the old
    // generation still becomes `draining` and finishes its turns there.
    if state.is_machine_draining(&machine_id) {
        loop {
            let still_candidate = state
                .candidate_runners
                .read()
                .await
                .get(&machine_id)
                .map(|handle| handle.conn_id)
                == Some(conn_id);
            if !still_candidate {
                return;
            }
            let old_conn = state
                .runners
                .read()
                .await
                .get(&machine_id)
                .map(|handle| handle.conn_id);
            let Some(old_conn) = old_conn else {
                break;
            };
            if !state.is_machine_draining(&machine_id) {
                tracing::warn!(
                    conn_id,
                    machine_id = %machine_id,
                    "drain lease ended while in-flight turns remained; forcing cutover"
                );
                break;
            }
            let deadline = state
                .machine_drain_deadline(&machine_id)
                .unwrap_or_else(now_ms);
            let inflight = {
                let turns = state.active_turns.read().await;
                inflight_turns_for_conn(&turns, old_conn)
            };
            match decide_drain_wait(now_ms(), deadline, inflight) {
                DrainWaitDecision::Cutover => break,
                DrainWaitDecision::ForceCutover => {
                    tracing::warn!(
                        conn_id,
                        machine_id = %machine_id,
                        inflight,
                        "drain budget expired with in-flight turns; forcing cutover"
                    );
                    break;
                }
                DrainWaitDecision::Wait => {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }
        }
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
    // Persist the new active generation before the old generation is told
    // `hub.drain`: anything the retiring runner does on that notice (or a
    // hub restart right after it) must observe the new generation as truth.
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
    release_machine_drain_and_flush(state, machine_id).await;
}

/// Retire an existing active generation when a newer active generation
/// connects directly (for example a runner that received cutover while the
/// hub missed the candidate step, or a reconnect ordering where B says hello
/// as active before A's old socket closed). The old connection moves to
/// `draining` and is told `hub.drain`; it is never dropped while turns run.
pub(crate) async fn retire_active_for_upgrade(
    state: &AppState,
    machine_id: &str,
    old: RunnerHandle,
    successor_generation: u64,
) -> bool {
    if old
        .generation
        .is_none_or(|generation| successor_generation <= generation)
    {
        return false;
    }
    let mut retiring = old.clone();
    retiring.role = "draining".to_string();
    {
        let mut guard = state.draining_runners.write().await;
        let list = guard.entry(machine_id.to_string()).or_default();
        list.retain(|handle| handle.conn_id != retiring.conn_id);
        list.push(retiring.clone());
        if list.len() > MAX_DRAINING_GENERATIONS
            && let Some((index, _)) = list
                .iter()
                .enumerate()
                .min_by_key(|(_, h)| (h.generation.unwrap_or(0), h.connected_at_ms))
        {
            let evicted = list.remove(index);
            evicted.shutdown.notify_one();
        }
    }
    send_runner_notification(
        &retiring,
        methods::HUB_DRAIN,
        json!({
            "reason": "runtime_upgraded",
            "successorGeneration": successor_generation,
        }),
    );
    crate::terminal::cleanup_runner_terminals_for_upgrade(state, retiring.conn_id);
    tracing::info!(
        machine_id = %machine_id,
        old_conn_id = retiring.conn_id,
        old_generation = ?retiring.generation,
        successor_generation,
        "newer active generation connected directly; old generation moved to draining"
    );
    true
}

/// An active hello supersedes any pending candidate of the same machine: the
/// candidate can no longer be cut over to the same generation.
pub(crate) async fn supersede_candidate_for_active(state: &AppState, machine_id: &str) {
    if let Some(candidate) = state.candidate_runners.write().await.remove(machine_id) {
        send_runner_notification(
            &candidate,
            methods::HUB_DRAIN,
            json!({ "reason": "active_generation_reconnected" }),
        );
    }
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
    // A failed cutover restores the old generation: release any drain hold
    // that was holding new prompts for the upgrade and flush them.
    release_machine_drain_and_flush(state, machine_id).await;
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

    #[test]
    fn drain_wait_decision_waits_for_inflight_and_forces_at_deadline() {
        assert_eq!(
            decide_drain_wait(1_000, 5_000, 0),
            DrainWaitDecision::Cutover
        );
        assert_eq!(decide_drain_wait(1_000, 5_000, 2), DrainWaitDecision::Wait);
        assert_eq!(
            decide_drain_wait(5_000, 5_000, 2),
            DrainWaitDecision::ForceCutover
        );
        assert_eq!(
            decide_drain_wait(6_000, 5_000, 1),
            DrainWaitDecision::ForceCutover
        );
        // No in-flight work left wins over an expired budget.
        assert_eq!(
            decide_drain_wait(6_000, 5_000, 0),
            DrainWaitDecision::Cutover
        );
    }

    #[test]
    fn inflight_turns_are_counted_per_owner_connection() {
        let turn = |conn_id: Option<u64>| ActiveTurn {
            turn_id: Some("t".into()),
            started_at_ms: 1,
            waiting_since_ms: 1,
            machine_id: Some("m".into()),
            command_id: None,
            prompt_message_id: None,
            started: true,
            conn_id,
        };
        let mut turns = HashMap::new();
        turns.insert("s1".to_string(), turn(Some(10)));
        turns.insert("s2".to_string(), turn(Some(10)));
        turns.insert("s3".to_string(), turn(Some(11)));
        turns.insert("s4".to_string(), turn(None));
        assert_eq!(inflight_turns_for_conn(&turns, 10), 2);
        assert_eq!(inflight_turns_for_conn(&turns, 11), 1);
        assert_eq!(inflight_turns_for_conn(&turns, 12), 0);
    }

    #[test]
    fn rollback_capability_is_parsed_from_hello_extra() {
        let hello: RunnerHello = serde_json::from_value(json!({
            "machineId": "m-1",
            "slot": "a",
            "generation": 1,
            "role": "active",
            "capabilities": {
                "gatewayRoutes": true,
                "rollbackFromGeneration": 2
            }
        }))
        .unwrap();
        assert_eq!(rollback_from_generation(&hello), Some(2));
        let legacy: RunnerHello = serde_json::from_value(json!({
            "machineId": "m-1",
            "slot": "a",
            "generation": 1
        }))
        .unwrap();
        assert_eq!(rollback_from_generation(&legacy), None);
    }
}
