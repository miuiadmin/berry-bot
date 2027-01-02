//! Queue reconciliation, untaken prompt reclamation, live turn-event
//! observation, and client-stop tracking extracted from `queue.rs`
//! (graduating `queue.rs` < 1,500 lines).

use berry_protocol::{
    AttachmentRef, BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel,
    EventIdInput, EventSource, Origin, RunnerActiveTurn, SourceKind, derive_event_id,
};
use berry_store::QueuedPromptRow;
use sqlx::Row;

use crate::error::ApiError;
use crate::http::session_cwd;
use crate::queue::{
    UNTAKEN_PROMPT_MAX_AGE_MS, dispatch_next_queued, dispatch_next_queued_locked,
    record_prompt_cancelled_as, sync_active_turn,
};
use crate::state::{ActiveTurn, AppState, broadcast_event, now_ms};

/// Apply turn lifecycle events (`turn.started` / `turn.ended`) from a runner
/// batch in order, then dispatch the next queued prompt for every session that
/// became idle. Acquires `queue_gate`; call after the `runner.event` response
/// has been sent so the runner sees its response before any new command.
pub async fn handle_turn_end_transitions(state: &AppState, turn_events: &[(String, BerryEvent)]) {
    handle_turn_end_transitions_from(state, turn_events, None).await;
}

/// As [`handle_turn_end_transitions`], with the runner connection the events
/// arrived on (`P12`: a turn started by a draining generation binds to that
/// connection for control-frame affinity even when no placeholder existed).
pub async fn handle_turn_end_transitions_from(
    state: &AppState,
    turn_events: &[(String, BerryEvent)],
    owner_conn: Option<u64>,
) {
    if turn_events.is_empty() {
        return;
    }
    let _gate = state.queue_gate.lock().await;
    let mut cleared: std::collections::HashSet<String> = std::collections::HashSet::new();
    for (session_id, event) in turn_events {
        if matches!(event.payload, BerryEventPayload::TurnStarted { .. }) {
            crate::session_tasks::note_turn_started(state, session_id);
        }
        if observe_turn_event(state, session_id, event, owner_conn).await {
            cleared.insert(session_id.clone());
        }
    }
    for session_id in cleared {
        dispatch_next_queued_locked(state, &session_id).await;
    }
}

/// Whether the session's active turn is still owned by a live draining
/// generation (`P12`). Such a turn is not an incoming runner's to end or
/// take back.
pub(crate) async fn turn_owned_by_draining(state: &AppState, session_id: &str) -> bool {
    let owner = state
        .active_turns
        .read()
        .await
        .get(session_id)
        .and_then(|turn| turn.conn_id);
    match owner {
        Some(owner) => state
            .runner_by_conn_id(owner)
            .await
            .is_some_and(|handle| handle.role == "draining"),
        None => false,
    }
}

/// A prompt command the runner answered without ever starting a turn: it
/// was already completed by this runner earlier under the same
/// `clientMessageId` (the runner's bounded dedup table), so the hub's
/// dispatch placeholder is not a real turn. Settle it as a turn end would —
/// mark the prompt taken so reconciliation cannot hand it back out, clear
/// the placeholder, append `turn.ended` so clients stop waiting, and release
/// the session's next queued prompt. `false` when no unstarted placeholder
/// belongs to `command_id` (a normal turn's own end, or an unrelated
/// receipt).
pub(crate) async fn settle_duplicate_prompt(state: &AppState, command_id: &str) -> bool {
    let taken = {
        let mut guard = state.active_turns.write().await;
        let session_id = guard.iter().find_map(|(session_id, turn)| {
            (!turn.started && turn.command_id.as_deref() == Some(command_id))
                .then(|| session_id.clone())
        });
        let Some(session_id) = session_id else {
            return false;
        };
        guard.remove(&session_id).map(|turn| (session_id, turn))
    };
    let Some((session_id, turn)) = taken else {
        return false;
    };
    state.stale_turns.write().await.remove(&session_id);
    if let Some(message_id) = turn.prompt_message_id.as_deref() {
        let now = now_ms();
        if let Err(err) = state
            .store
            .mark_message_invoked(&session_id, message_id, now)
            .await
        {
            tracing::warn!(
                error = %err,
                session_id = %session_id,
                message_id,
                "failed to mark a duplicate prompt taken"
            );
        }
        if let Err(err) = state
            .store
            .set_message_delivery_state(&session_id, message_id, "dispatched")
            .await
        {
            tracing::warn!(
                error = %err,
                session_id = %session_id,
                message_id,
                "failed to settle a duplicate prompt"
            );
        }
    }
    sync_active_turn(state, &session_id).await;
    crate::queue::end_turns_as(
        state,
        vec![(session_id, turn)],
        "cancelled",
        "duplicate_prompt",
        "the prompt was already completed on this runner",
    )
    .await;
    true
}

/// Take back every prompt of the session that was handed out before the
/// runner connected (`connected_at`), not older than `since_created_at`, and
/// that no agent ever took — not counting `held`, the prompt the connection
/// this answers is holding: it is where it should be, however early it was
/// made. A person's goes back to the head of the queue and is handed out
/// again ([`take_back_untaken_prompt`]); a task's is cancelled where it
/// lies, for the task sends its prompt again by itself. What was handed back
/// is dispatched at once when a runner is there.
pub(crate) async fn take_back_untaken_prompts(
    state: &AppState,
    session_id: &str,
    connected_at: i64,
    since_created_at: i64,
    held: Option<&str>,
) {
    let reason = "runner_restarted";
    let untaken = match state
        .store
        .list_untaken_dispatched_prompts(session_id, connected_at, since_created_at)
        .await
    {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, session_id = %session_id, "failed to list the prompts the runner never took");
            return;
        }
    };
    let mut handed_back = false;
    for (message_id, local_id) in untaken {
        if held == Some(message_id.as_str()) {
            continue;
        }
        if message_id.starts_with(TASK_PROMPT_PREFIX) {
            if let Err(err) = record_prompt_cancelled_as(
                state,
                session_id,
                &message_id,
                local_id.as_deref(),
                reason,
            )
            .await
            {
                tracing::warn!(error = %err, session_id = %session_id, "failed to take back a task's prompt the runner never took");
            }
            continue;
        }
        match take_back_untaken_prompt(state, session_id, &message_id, local_id.as_deref(), reason)
            .await
        {
            Ok(true) => {
                tracing::info!(
                    session_id = %session_id,
                    client_message_id = %message_id,
                    "a prompt no agent took is back at the head of the queue"
                );
                handed_back = true;
            }
            Ok(false) => {}
            Err(err) => tracing::warn!(
                error = %err.code,
                session_id = %session_id,
                client_message_id = %message_id,
                "failed to take back a prompt the runner never took"
            ),
        }
    }
    if handed_back {
        dispatch_next_queued(state, session_id).await;
        crate::queue_wait::spawn_prompt_wait_sync(state, [session_id.to_string()]);
    }
}

/// The message id every prompt a session task sends begins with
/// (`SessionTaskRow::local_id_for_run`).
pub(crate) const TASK_PROMPT_PREFIX: &str = "berry-task:";

/// Put a person's prompt the hub handed out and no agent ever took back at
/// the head of the session's queue, said with `prompt.requeued`: its row says
/// `queued` again, as after any dispatch that did not reach the runner.
///
/// `false` when nothing says what the prompt was any more (its message row is
/// gone or holds no text): it is cancelled where it lies instead, so the
/// session is not left with a row that would never settle.
pub(crate) async fn take_back_untaken_prompt(
    state: &AppState,
    session_id: &str,
    message_id: &str,
    local_id: Option<&str>,
    reason: &str,
) -> Result<bool, ApiError> {
    let message = match state.store.get_message(session_id, message_id).await {
        Ok(Some(message)) => Some(message),
        Ok(None) => None,
        Err(err) => return Err(ApiError::from_store(err)),
    };
    // The projected user message is the prompt as it was posted
    // (`files::user_message_content`): the text, and the attachments' refs.
    let text = message
        .as_ref()
        .and_then(|message| message.content.get("text"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .filter(|text| !text.trim().is_empty());
    let (Some(message), Some(text)) = (message, text) else {
        tracing::warn!(
            session_id = %session_id,
            client_message_id = %message_id,
            "a prompt the runner never took says no text; it is cancelled where it lies"
        );
        record_prompt_cancelled_as(state, session_id, message_id, local_id, "runner_restarted")
            .await?;
        return Ok(false);
    };
    let attachments: Vec<AttachmentRef> = message
        .content
        .get("attachments")
        .and_then(|refs| serde_json::from_value(refs.clone()).ok())
        .unwrap_or_default();
    let session = match state.store.get_session(session_id).await {
        Ok(Some(session)) => session,
        Ok(None) => return Ok(false),
        Err(err) => return Err(ApiError::from_store(err)),
    };
    state
        .store
        .requeue_prompt_first(
            session_id,
            message_id,
            &state.gen_id("cmd"),
            &text,
            session_cwd(&session).as_deref(),
            &attachments,
            message.created_at,
        )
        .await
        .map_err(ApiError::from_store)?;
    state.note_prompt_redelivery(session_id, message_id);
    realign_queued_projection(state, session_id).await;
    if let Err(err) = state
        .store
        .set_message_delivery_state(session_id, message_id, "queued")
        .await
    {
        tracing::warn!(error = %err, session_id = %session_id, "failed to mark a handed-back message queued");
    }
    // The key carries the time: a prompt handed back twice says so twice.
    let event = build_hub_event(
        session_id,
        "prompt.requeued",
        &format!("{message_id}:{}", now_ms()),
        BerryEventPayload::PromptRequeued {
            client_message_id: Some(message_id.to_string()),
            local_id: Some(local_id.unwrap_or(message_id).to_string()),
            reason: Some(reason.to_string()),
        },
    );
    append_hub_event(state, session_id, event).await?;
    crate::turn_ledger::on_prompt_requeued_best_effort(state, session_id, message_id, now_ms())
        .await;
    Ok(true)
}

/// Reclaim the prompts a runner connection never accepted when that
/// connection goes away: their messages are still `sent` (a runner that
/// advertises `capabilities.acceptedReceipt` sends `accepted` before it runs
/// anything), so no agent ever took them. The unstarted active placeholder is
/// dropped, the prompt goes back to the head of the session's durable queue
/// with `prompt.requeued` (its message says `queued`), and the machine's next
/// runner connection dispatches it again from `runner.hello` — instead of
/// waiting for that hello plus the 10 s settle, or for a runner that never
/// comes back.
///
/// Only while `conn_id` is still the machine's connection: a newer connection
/// that took over owns the machine (its hello reports the turns it runs).
///
/// `sent` is what the hub knows, not what the runner did: one it had accepted
/// whose receipt went with the connection still runs, and the row put back
/// here would hand it out a second time. It does not: the row is dropped
/// when the turn is heard of and the queue gets to it
/// ([`dispatch_next_queued_locked`]).
pub async fn reclaim_unaccepted_prompts(state: &AppState, machine_id: &str, conn_id: u64) {
    let _gate = state.queue_gate.lock().await;
    let still_current = state
        .runners
        .read()
        .await
        .get(machine_id)
        .map(|handle| handle.conn_id == conn_id)
        .unwrap_or(false);
    if !still_current {
        return;
    }
    let since = now_ms() - UNTAKEN_PROMPT_MAX_AGE_MS;
    for session_id in machine_session_ids(state, machine_id).await {
        let sent = match state
            .store
            .list_sent_unaccepted_prompts(&session_id, since)
            .await
        {
            Ok(rows) => rows,
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    session_id = %session_id,
                    "failed to list prompts a runner never accepted"
                );
                continue;
            }
        };
        for (message_id, local_id) in sent {
            // A started turn (or a different prompt's placeholder) owns this
            // session for now: the prompt is not the one waiting on this
            // connection, so leave it to the turn's own recovery.
            {
                let mut active = state.active_turns.write().await;
                match active.get(&session_id) {
                    Some(turn)
                        if !turn.started
                            && turn.prompt_message_id.as_deref() == Some(message_id.as_str()) =>
                    {
                        active.remove(&session_id);
                    }
                    Some(_) => continue,
                    None => {}
                }
            }
            state.stale_turns.write().await.remove(&session_id);
            sync_active_turn(state, &session_id).await;
            match take_back_untaken_prompt(
                state,
                &session_id,
                &message_id,
                local_id.as_deref(),
                "runner_disconnected",
            )
            .await
            {
                Ok(true) => tracing::info!(
                    session_id = %session_id,
                    client_message_id = %message_id,
                    "a prompt the runner never accepted is back at the head of the queue"
                ),
                Ok(false) => {}
                Err(err) => tracing::warn!(
                    error = %err.code,
                    session_id = %session_id,
                    client_message_id = %message_id,
                    "failed to take back a prompt the runner never accepted"
                ),
            }
        }
    }
}

/// After a runner (re)connects, clear the active tracking that belongs to
/// other connections for its sessions, put back the turns the runner says it
/// is still running, and try to dispatch the head of each session's durable
/// queue (left alone while a turn is active). A turn outlives the connection
/// it was dispatched on: a hub that restarted, or that lost the connection,
/// hears of it here and keeps queuing prompts behind it instead of taking the
/// session for idle. A runner that reports nothing gets the old treatment:
/// everything of the other connections is cleared.
///
/// What went to `conn_id` — this very connection — since its handle was
/// registered stays. The handle is registered before this runs (a prompt can
/// be dispatched the moment a machine is online), so a prompt may already be
/// out on it; clearing its placeholder left the turn's `turn.started` with
/// no prompt to note as taken, and the prompt was run again at the runner's
/// next start (2026-12-29).
pub async fn dispatch_queue_for_machine(
    state: &AppState,
    machine_id: &str,
    running: &[RunnerActiveTurn],
    conn_id: u64,
) {
    let _gate = state.queue_gate.lock().await;
    let session_ids = machine_session_ids(state, machine_id).await;
    // In-flight turns owned by a live draining generation survive an active
    // generation's (re)hello: only turns of the replaced connection are let go.
    let draining_conns: std::collections::HashSet<u64> = {
        let draining = state.draining_runners.read().await;
        draining
            .get(machine_id)
            .map(|list| list.iter().map(|handle| handle.conn_id).collect())
            .unwrap_or_default()
    };
    // What the hub held of this machine's turns across the connection
    // (`clear_machine_active_turns_if_current`) is let go of here: a turn the
    // runner does not name is ended once its spool is heard
    // (`end_turns_the_runner_no_longer_runs`), not before.
    state
        .suspended_turns
        .write()
        .await
        .retain(|session_id, _| !session_ids.iter().any(|id| id == session_id));
    for session_id in &session_ids {
        clear_session_active_turns_locked(state, session_id, Some(conn_id), &draining_conns).await;
    }
    let now = now_ms();
    for turn in running {
        // A runner speaks for its own sessions only.
        if !session_ids.iter().any(|id| id == &turn.session_id) {
            continue;
        }
        let started_at_ms = if turn.started_at_ms > 0 && turn.started_at_ms <= now {
            turn.started_at_ms
        } else {
            now
        };
        state.active_turns.write().await.insert(
            turn.session_id.clone(),
            ActiveTurn {
                turn_id: Some(turn.turn_id.clone()),
                // The runner's clock, taken at its word unless it is ahead.
                started_at_ms,
                waiting_since_ms: started_at_ms,
                machine_id: Some(machine_id.to_string()),
                command_id: None,
                // The message it runs, so a `turn.started` the hub hears
                // only now still notes when the agent took it.
                prompt_message_id: turn.prompt_message_id.clone(),
                started: true,
                conn_id: Some(conn_id),
            },
        );
        // The runner says it still runs this turn: the row says so too.
        if let Err(err) = state
            .store
            .set_session_active_turn(
                &turn.session_id,
                Some(&turn.turn_id),
                Some(started_at_ms),
                None,
                turn.prompt_message_id.as_deref(),
            )
            .await
        {
            tracing::warn!(error = %err, session_id = %turn.session_id, "failed to persist the turn the runner reported");
        }
        // Reconcile the durable ledger with the reconnecting runner: a job
        // that was only Leased before the hub/connection dropped becomes
        // Running under the same lease fence.
        crate::turn_ledger::on_turn_started_best_effort(
            state,
            &turn.session_id,
            Some(&turn.turn_id),
            turn.prompt_message_id.as_deref(),
            started_at_ms,
            Some(conn_id),
        )
        .await;
    }
    // One machine-wide admission pass: a runner with capacity gets at most
    // its free slots' worth of prompts, chosen fairly across sessions.
    crate::machine_admission::schedule_machine_locked(state, machine_id).await;
}

pub(crate) async fn machine_session_ids(state: &AppState, machine_id: &str) -> Vec<String> {
    match sqlx::query(
        "SELECT id FROM sessions WHERE machine_id = ? ORDER BY updated_at ASC, id ASC",
    )
    .bind(machine_id)
    .fetch_all(state.store.pool())
    .await
    {
        Ok(rows) => rows
            .iter()
            .filter_map(|row| row.try_get::<String, _>("id").ok())
            .collect(),
        Err(err) => {
            tracing::warn!(error = %err, machine_id = %machine_id, "failed to list sessions for machine");
            Vec::new()
        }
    }
}

/// Forget the session's active turn and its superseded turns, unless the
/// turn went to connection `keep`: that one is where it belongs.
pub(crate) async fn clear_session_active_turns_locked(
    state: &AppState,
    session_id: &str,
    keep: Option<u64>,
    keep_draining: &std::collections::HashSet<u64>,
) {
    let mut guard = state.active_turns.write().await;
    if guard.get(session_id).is_none_or(|turn| {
        let owned_by_draining = turn
            .conn_id
            .is_some_and(|conn_id| keep_draining.contains(&conn_id));
        turn.conn_id != keep && !owned_by_draining
    }) {
        guard.remove(session_id);
    }
    drop(guard);
    state.stale_turns.write().await.remove(session_id);
}

/// Update active-turn tracking for one event. Returns `true` when a
/// `turn.ended` cleared the active turn (caller may dispatch the next prompt).
pub(crate) async fn observe_turn_event(
    state: &AppState,
    session_id: &str,
    event: &BerryEvent,
    owner_conn: Option<u64>,
) -> bool {
    match &event.payload {
        BerryEventPayload::TurnStarted { .. } => {
            let turn_id = event
                .turn_id
                .clone()
                .or_else(|| event.source.native_turn_id.clone());
            let started = if event.timestamp > 0 {
                event.timestamp
            } else {
                now_ms()
            };
            // Usually a dispatch placeholder already names the machine; a
            // turn first heard of from an event gets it from the session.
            let machine_id = state
                .active_turns
                .read()
                .await
                .get(session_id)
                .and_then(|turn| turn.machine_id.clone());
            let machine_id = match machine_id {
                Some(machine_id) => Some(machine_id),
                None => state
                    .store
                    .get_session(session_id)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|session| session.machine_id)
                    .filter(|machine| !machine.trim().is_empty()),
            };
            let mut guard = state.active_turns.write().await;
            let entry = guard
                .entry(session_id.to_string())
                .or_insert_with(|| ActiveTurn {
                    turn_id: None,
                    started_at_ms: started,
                    waiting_since_ms: started,
                    machine_id: machine_id.clone(),
                    command_id: None,
                    prompt_message_id: None,
                    started: false,
                    conn_id: owner_conn,
                });
            if entry.machine_id.is_none() {
                entry.machine_id = machine_id;
            }
            // A turn started on a draining generation binds to that
            // connection: approvals/cancels must keep reaching it even if
            // the hub only learned of the turn from this event.
            let same_turn = entry.turn_id.is_none()
                || entry.turn_id.as_deref() == turn_id.as_deref()
                || entry.turn_id.as_deref() == Some("");
            if owner_conn.is_some() && (entry.conn_id.is_none() || same_turn) {
                entry.conn_id = owner_conn;
            }
            entry.turn_id = turn_id.clone();
            entry.started_at_ms = started;
            entry.started = true;
            let prompt_message_id = entry.prompt_message_id.take();
            let turn_key = entry.turn_id.clone();
            drop(guard);
            // With no placeholder for the turn, or one holding no prompt —
            // its connection went and the prompt came back as never accepted,
            // which the runner may have accepted all the same — the hub's own
            // note of what it handed out under this turn says which prompt it
            // runs. Heard of, the note is gone.
            let handed_out = turn_id
                .as_deref()
                .and_then(|turn_id| state.take_handed_out(session_id, turn_id));
            let prompt_message_id = prompt_message_id.or(handed_out);
            crate::turn_ledger::on_turn_started_best_effort(
                state,
                session_id,
                turn_id.as_deref(),
                prompt_message_id.as_deref(),
                started,
                owner_conn,
            )
            .await;
            // The prompt's own timestamp starts the first-live metric
            // (`residual-latency-9`): it is read once here, at the turn's
            // start, and the first live delta compares against it.
            let prompt_at = match prompt_message_id.as_deref() {
                Some(message_id) => state
                    .store
                    .get_message(session_id, message_id)
                    .await
                    .ok()
                    .flatten()
                    .map(|message| message.created_at)
                    .unwrap_or(started),
                None => started,
            };
            state
                .turn_prompt_at
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(session_id.to_string(), (turn_key, prompt_at));
            // The agent took the prompt, and `invoked_at` is that fact (the old
            // hub stamped it on the CLI's `messages-consumed`). First write
            // wins: a replayed `turn.started` never moves a row's place.
            if let Some(message_id) = prompt_message_id {
                if let Err(err) = state
                    .store
                    .mark_message_invoked(session_id, &message_id, started)
                    .await
                {
                    tracing::warn!(error = %err, session_id = %session_id, "failed to note the taken prompt");
                }
                // A turn starting says the prompt was taken, whatever its
                // delivery state still said: a runner that accepted a prompt
                // whose receipt was lost to a hub restart would otherwise
                // leave the message `sent` for good.
                if let Err(err) = state
                    .store
                    .set_message_delivery_state(session_id, &message_id, "dispatched")
                    .await
                {
                    tracing::warn!(error = %err, session_id = %session_id, "failed to mark a taken prompt dispatched");
                }
                // The prompt's place on the (epoch, seq) timeline is this
                // turn.started event (a prompt dispatched from the queue had
                // been placed at its enqueue event; it moves forward here,
                // as its projection position does).
                if let Some(event_seq) = event.seq
                    && let Err(err) = state
                        .store
                        .set_message_event_seq(session_id, &message_id, event_seq)
                        .await
                {
                    tracing::warn!(error = %err, session_id = %session_id, "failed to place the taken prompt on the timeline");
                }
            }
            false
        }
        BerryEventPayload::TurnEnded { outcome, error, .. } => {
            let ended_turn = event
                .turn_id
                .clone()
                .or_else(|| event.source.native_turn_id.clone());
            crate::turn_ledger::on_turn_ended_best_effort(
                state,
                session_id,
                ended_turn.as_deref(),
                outcome,
                error.as_deref(),
                if event.timestamp > 0 {
                    event.timestamp
                } else {
                    now_ms()
                },
            )
            .await;
            // A superseded turn (steer/cancel race) ending must never clear the
            // newer active turn or trigger queue dispatch.
            {
                let mut stale = state.stale_turns.write().await;
                if let Some(list) = stale.get_mut(session_id) {
                    match ended_turn.as_deref() {
                        Some(ended) => {
                            if let Some(pos) = list.iter().position(|t| t == ended) {
                                list.remove(pos);
                                if list.is_empty() {
                                    stale.remove(session_id);
                                }
                                return false;
                            }
                        }
                        None if !list.is_empty() => {
                            list.remove(0);
                            if list.is_empty() {
                                stale.remove(session_id);
                            }
                            return false;
                        }
                        _ => {}
                    }
                }
            }
            let mut guard = state.active_turns.write().await;
            let Some(active) = guard.get(session_id) else {
                return false;
            };
            if let (Some(current), Some(ended)) = (active.turn_id.as_deref(), ended_turn.as_deref())
                && current != ended
            {
                // An older turn ended after a newer turn started: ignore.
                return false;
            }
            guard.remove(session_id);
            drop(guard);
            state
                .turn_prompt_at
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(session_id);
            state
                .turn_first_live_seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(session_id);
            true
        }
        _ => false,
    }
}

/// How long the hub remembers that a client asked to stop a turn: long
/// enough for the runner's `turn.ended` to find it, short enough that the
/// note can hardly outlive the turn it is about.
const CLIENT_STOP_TTL_MS: i64 = 10 * 60 * 1000;
/// When the hub had no id for the turn a client asked to stop, only an
/// ending this soon after the request is taken to be that turn's.
const CLIENT_STOP_UNNAMED_MS: i64 = 30_000;

/// A client asked to stop a turn of this session — a cancel, a steer, a
/// deliver-now. Remember which turn, so that its ending is not told of.
pub fn note_client_stopped_turn(state: &AppState, session_id: &str, turn_id: Option<String>) {
    let now = now_ms();
    let mut stopped = state
        .client_stopped_turns
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    stopped.retain(|_, (_, at)| now.saturating_sub(*at) < CLIENT_STOP_TTL_MS);
    stopped.insert(session_id.to_string(), (turn_id, now));
}

/// The client asked to stop the session's active turn: remember that turn.
/// With no turn running there is nothing to remember — a bare cancel must
/// not cover a turn that starts later.
pub async fn note_client_stopped_active_turn(state: &AppState, session_id: &str) {
    let turn_id = {
        let guard = state.active_turns.read().await;
        guard.get(session_id).map(|turn| turn.turn_id.clone())
    };
    if let Some(turn_id) = turn_id {
        note_client_stopped_turn(state, session_id, turn_id);
    }
}

/// The stop the client asked for could not be sent: the turn runs on, and
/// its ending is an ending like any other.
pub fn forget_client_stopped_turn(state: &AppState, session_id: &str) {
    state
        .client_stopped_turns
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(session_id);
}

/// Whether this event is the ending — other than by completing — of a turn
/// the client itself asked to stop. Such a turn is told of nowhere: whoever
/// sent the cancel, the steer or the deliver-now is in the session and knows
/// — in the first eighteen minutes of 2026-12-29 all six pushes were such
/// endings, and the first two spent the day's ServerChan. A turn that ends
/// without such a request —
/// a runner upgrade, a machine going away, a hub restart — still is told of.
/// The note is spent by the match.
pub async fn turn_stopped_by_client(
    state: &AppState,
    session_id: &str,
    event: &BerryEvent,
) -> bool {
    let BerryEventPayload::TurnEnded { outcome, .. } = &event.payload else {
        return false;
    };
    if outcome == "completed" {
        return false;
    }
    let now = now_ms();
    let mut stopped = state
        .client_stopped_turns
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((stopped_turn, at)) = stopped.get(session_id) else {
        return false;
    };
    let ended_turns = [
        event.turn_id.as_deref(),
        event.source.native_turn_id.as_deref(),
    ];
    let matches = match stopped_turn.as_deref() {
        Some(stopped_id) => ended_turns.contains(&Some(stopped_id)),
        None => now.saturating_sub(*at) < CLIENT_STOP_UNNAMED_MS,
    };
    if matches {
        stopped.remove(session_id);
    }
    matches
}

/// The first live delta of a turn (`message.delta` / `thinking.delta`): note
/// once per turn how long it took from the prompt and from `turn.started`
/// (`residual-latency-9`). One log line and one `turn.first_live` observation
/// — never per delta (a long thinking turn is tens of thousands of deltas),
/// and no message text.
pub async fn note_first_live_delta(
    state: &AppState,
    namespace: &str,
    session_id: &str,
    event: &BerryEvent,
) {
    let kind = match &event.payload {
        BerryEventPayload::MessageDelta { .. } => "message.delta",
        BerryEventPayload::ThinkingDelta { .. } => "thinking.delta",
        _ => return,
    };
    let active = {
        let guard = state.active_turns.read().await;
        guard
            .get(session_id)
            .map(|turn| (turn.turn_id.clone(), turn.started_at_ms))
    };
    let Some((active_turn_id, started_at_ms)) = active else {
        return;
    };
    let turn_id = event
        .turn_id
        .clone()
        .or_else(|| event.source.native_turn_id.clone())
        .or(active_turn_id);
    let key = turn_id
        .clone()
        .unwrap_or_else(|| format!("started:{started_at_ms}"));
    {
        let mut seen = state
            .turn_first_live_seen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if seen.get(session_id).map(String::as_str) == Some(key.as_str()) {
            return;
        }
        seen.insert(session_id.to_string(), key);
    }
    let prompt_at = state
        .turn_prompt_at
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(session_id)
        .filter(|(for_turn, _)| {
            turn_id.is_none() || for_turn.is_none() || for_turn.as_deref() == turn_id.as_deref()
        })
        .map(|(_, at)| *at)
        .unwrap_or(started_at_ms);
    let now = now_ms();
    let first_live_ms = now.saturating_sub(prompt_at).max(0);
    let since_turn_started_ms = now.saturating_sub(started_at_ms).max(0);
    tracing::info!(
        session_id = %session_id,
        turn_id = turn_id.as_deref().unwrap_or(""),
        first_live_ms,
        since_turn_started_ms,
        kind,
        "turn first live delta"
    );
    crate::activity::record_observation(
        state,
        namespace,
        Some(session_id),
        None,
        "turn.first_live",
        None,
        Some(serde_json::json!({
            "turnId": turn_id,
            "firstLiveMs": first_live_ms,
            "sinceTurnStartedMs": since_turn_started_ms,
            "kind": kind,
            "eventId": event.event_id,
            "seq": event.seq,
        })),
    )
    .await;
}

/// A hub-made event for a session's log (source `hub`, state channel).
pub(crate) fn build_hub_event(
    session_id: &str,
    event_type: &'static str,
    native_item_id: &str,
    payload: BerryEventPayload,
) -> BerryEvent {
    let event_id = derive_event_id(&EventIdInput {
        session_id,
        agent: None,
        native_session_id: None,
        native_turn_id: None,
        native_item_id: Some(native_item_id),
        event_type,
        revision: None,
    });
    BerryEvent {
        schema_version: BERRY_EVENT_SCHEMA_VERSION,
        event_id,
        session_id: session_id.to_string(),
        turn_id: None,
        epoch: None,
        seq: None,
        timestamp: now_ms(),
        source_seq: None,
        ingested_at: None,
        source: EventSource {
            kind: SourceKind::Hub,
            ..Default::default()
        },
        parent_event_id: None,
        correlation_id: None,
        channel: Channel::State,
        origin: Some(Origin::Live),
        payload,
    }
}

/// Pending permission and question requests of a session: `(request id, what it is about)`.
pub(crate) async fn pending_requests(
    state: &AppState,
    session_id: &str,
) -> Vec<(String, String, Option<i64>)> {
    let Ok(projection) = state.store.get_session_state(session_id).await else {
        return Vec::new();
    };
    let projection = projection.unwrap_or_default();
    let mut out: Vec<(String, String, Option<i64>)> = projection
        .pending_permissions
        .iter()
        .map(|request| {
            (
                request.request_id.clone(),
                request
                    .title
                    .clone()
                    .filter(|title| !title.trim().is_empty())
                    .unwrap_or_else(|| {
                        request
                            .kind
                            .clone()
                            .unwrap_or_else(|| "request".to_string())
                    }),
                None,
            )
        })
        .collect();
    out.extend(
        projection
            .questions
            .iter()
            .map(|question| (question.request_id.clone(), "question".to_string(), None)),
    );
    out
}

/// Store a hub event in the session's log and tell its subscribers; returns
/// the journal seq the event occupies (`None` for a duplicate the log
/// already held).
pub(crate) async fn append_hub_event_seq(
    state: &AppState,
    session_id: &str,
    event: BerryEvent,
) -> Result<Option<i64>, ApiError> {
    let outcome = state
        .store
        .append_event(session_id, event)
        .await
        .map_err(ApiError::from_store)?;
    if !outcome.deduplicated {
        broadcast_event(state, session_id, &outcome.event).await;
    }
    Ok(outcome.event.seq)
}

/// Store a hub event in the session's log and tell its subscribers.
pub(crate) async fn append_hub_event(
    state: &AppState,
    session_id: &str,
    event: BerryEvent,
) -> Result<(), ApiError> {
    let _ = append_hub_event_seq(state, session_id, event).await?;
    Ok(())
}

/// Store a hub-written turn event with the same post-append effects a
/// runner's event gets: broadcast, outbound notifications / Web Push (unless
/// the person stopped the turn), and the bots' ledger. Returns the stored
/// event (carrying its seq) when it was new, `None` for a duplicate.
pub(crate) async fn append_hub_turn_event(
    state: &AppState,
    session_id: &str,
    event: BerryEvent,
) -> Result<Option<BerryEvent>, ApiError> {
    let outcome = state
        .store
        .append_event(session_id, event)
        .await
        .map_err(ApiError::from_store)?;
    if outcome.deduplicated {
        return Ok(None);
    }
    let event = outcome.event;
    broadcast_event(state, session_id, &event).await;
    let stopped_by_client = turn_stopped_by_client(state, session_id, &event).await;
    if !stopped_by_client {
        crate::notice_planner::enqueue_for_event(state, &event).await;
    }
    crate::bots::event_arrived(state, session_id, &event);
    Ok(Some(event))
}

/// Re-insert a removed queue row at its original `queue_id` after a failed
/// dispatch/steer step.
pub(crate) async fn restore_queue_row(state: &AppState, item: &QueuedPromptRow, session_id: &str) {
    if let Err(err) = state.store.restore_queued_prompt(item).await {
        tracing::warn!(
            error = %err,
            session_id = %session_id,
            client_message_id = %item.client_message_id,
            "failed to restore queued prompt row"
        );
        return;
    }
    realign_queued_projection(state, session_id).await;
    crate::turn_ledger::on_prompt_requeued_best_effort(
        state,
        session_id,
        &item.client_message_id,
        now_ms(),
    )
    .await;
}

/// Re-align the queued block's projection order with the queue: the head
/// goes back to the boundary after settled timeline rows and the remaining
/// queued prompts follow it in FIFO order.
pub(crate) async fn realign_queued_projection(state: &AppState, session_id: &str) {
    if let Ok(Some(head)) = state.store.peek_next_queued_prompt(session_id).await
        && let Err(err) = state
            .store
            .resequence_queued_prompt(session_id, &head.client_message_id)
            .await
    {
        tracing::warn!(
            error = %err,
            session_id = %session_id,
            "failed to re-align queued prompt projections after restore"
        );
    }
}

/// Map "the client asked to cancel/steer an id that is not in the queue" to
/// either 409 `not_queued` (a message row exists and is no longer queued) or
/// 404 `queued_prompt_not_found`.
pub(crate) async fn not_in_queue_error(
    state: &AppState,
    session_id: &str,
    client_message_id: &str,
) -> ApiError {
    match state.store.get_message(session_id, client_message_id).await {
        Ok(Some(row)) if row.delivery_state != "queued" => ApiError::conflict(
            "not_queued",
            format!("prompt {client_message_id} is not queued"),
        ),
        Ok(_) => ApiError::not_found(
            "queued_prompt_not_found",
            format!("queued prompt {client_message_id} not found"),
        ),
        Err(err) => ApiError::from_store(err),
    }
}

/// Restore the active turn state after a failed steer dispatch and drop any
/// stale-turn entry we pushed for the superseded turn.
pub(crate) async fn restore_active(
    state: &AppState,
    session_id: &str,
    active_before: Option<ActiveTurn>,
    pushed_stale: Option<&str>,
) {
    if let Some(old_id) = pushed_stale {
        let mut stale = state.stale_turns.write().await;
        if let Some(list) = stale.get_mut(session_id) {
            if let Some(pos) = list.iter().position(|t| t == old_id) {
                list.remove(pos);
            }
            if list.is_empty() {
                stale.remove(session_id);
            }
        }
    }
    {
        let mut guard = state.active_turns.write().await;
        match active_before {
            Some(active) => {
                guard.insert(session_id.to_string(), active);
            }
            None => {
                guard.remove(session_id);
            }
        }
    }
    sync_active_turn(state, session_id).await;
}
