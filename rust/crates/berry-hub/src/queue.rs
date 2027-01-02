//! Per-session prompt queue + active-turn coordination (M3 B3a/B3b).
//!
//! A prompt posted while the session has no active turn takes the existing
//! immediate dispatch path (no hub events, state `dispatched`). When a turn is
//! active the prompt is queued in the durable `session_prompt_queue` table
//! (`prompt.queued`), and the queue head is dispatched (`prompt.consumed` +
//! `hub.command.prompt`) as soon as the active turn ends. A prompt posted
//! while its machine has no runner is queued the same way, and so is one
//! posted to a runner that came back but has not said yet that its offline
//! spool is drained — the hub hears first what became of what it handed out
//! before. Because the queue is persisted in MySQL it survives a hub
//! restart: a fresh hub sees the queued rows via `GET .../queue` and
//! dispatches the head when the runner says its spool is drained (on its
//! `runner.hello` for a runner that does not say it; or at the next
//! `turn.ended`).
//!
//! Lock discipline: `active_turns` and `stale_turns` are only held for short
//! synchronous sections — never across `.await` on I/O or a channel send.
//! Cross-step transitions (active check -> peek/pop -> append event -> send
//! frame) are serialized by [`AppState::queue_gate`]; the data locks are
//! acquired and released inside the gate's critical section.

use std::collections::HashSet;

use berry_protocol::{
    AttachmentRef, BerryEvent, BerryEventPayload, CancelCommandParams, CommandResponse,
    PromptCommandParams, QueuedPromptActionResponse, QueuedPromptDto, methods,
};
use berry_store::{NewMessage, SessionRow};

use crate::error::ApiError;
use crate::http::{
    prompt_session_info, record_command, runner_for_session, send_command_frame, session_cwd,
};
pub(crate) use crate::queue_reconcile::{
    TASK_PROMPT_PREFIX, append_hub_event, append_hub_event_seq, append_hub_turn_event,
    build_hub_event, pending_requests, take_back_untaken_prompt,
};
pub use crate::queue_reconcile::{
    dispatch_queue_for_machine, forget_client_stopped_turn, note_client_stopped_active_turn,
    note_client_stopped_turn, note_first_live_delta, reclaim_unaccepted_prompts,
    turn_stopped_by_client,
};
use crate::queue_reconcile::{
    machine_session_ids, not_in_queue_error, observe_turn_event, restore_active, restore_queue_row,
    take_back_untaken_prompts,
};
use crate::state::{ActiveTurn, AppState, SuspendedTurn, now_ms, runner_request};
use crate::turn_ledger as ledger;
use crate::ws_util::notification;

/// Read the session's active turn snapshot.
pub async fn active_turn(state: &AppState, session_id: &str) -> Option<ActiveTurn> {
    state.active_turns.read().await.get(session_id).cloned()
}

/// Whether the session's online runner sends an `accepted` receipt for a
/// prompt: the prompt's message waits as `sent` until it does.
pub(crate) async fn runner_awaits_prompt_receipt(state: &AppState, session: &SessionRow) -> bool {
    let Some(machine_id) = session
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return false;
    };
    state
        .runners
        .read()
        .await
        .get(machine_id)
        .is_some_and(|handle| handle.awaits_prompt_receipt)
}

/// Mirror the in-memory active turn of `session_id` onto its session row
/// (migration 0022). The row is the authority across a hub restart; the map
/// is the read cache. Failures are logged and do not fail the dispatch — the
/// turn's own `turn.started` / `turn.ended` transaction rewrites the row when
/// it arrives.
pub async fn sync_active_turn(state: &AppState, session_id: &str) {
    let active = active_turn(state, session_id).await;
    let res = match active {
        Some(turn) => {
            state
                .store
                .set_session_active_turn(
                    session_id,
                    turn.turn_id.as_deref(),
                    if turn.started {
                        Some(turn.started_at_ms)
                    } else {
                        None
                    },
                    turn.command_id.as_deref(),
                    turn.prompt_message_id.as_deref(),
                )
                .await
        }
        None => state.store.clear_session_active_turn(session_id).await,
    };
    if let Err(err) = res {
        tracing::warn!(error = %err, session_id, "failed to persist the active turn on the session row");
    }
}

/// Enqueue a prompt for a session that currently has an active turn.
///
/// Caller must hold `state.queue_gate`. Returns 202-equivalent
/// `CommandResponse { state: "queued" }`; re-posting the same
/// `clientMessageId` while it is still queued is idempotent (DB-backed) and
/// returns the original `commandId` without emitting a new event.
pub async fn enqueue_prompt_locked(
    state: &AppState,
    session: &SessionRow,
    prompt: &str,
    command_id: Option<&str>,
    client_message_id: Option<&str>,
    cwd: Option<&str>,
    attachments: &[AttachmentRef],
) -> Result<CommandResponse, ApiError> {
    let session_id = &session.id;
    let now = now_ms();
    let explicit_id = client_message_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let msg_id = explicit_id.clone().unwrap_or_else(|| state.gen_id("msg"));

    // Idempotency: an item with this id is already waiting in the durable queue.
    if let Some(existing) = state
        .store
        .find_queued_prompt(session_id, &msg_id)
        .await
        .map_err(ApiError::from_store)?
    {
        return Ok(CommandResponse {
            command_id: existing.command_id,
            state: "queued".to_string(),
            error: None,
        });
    }

    // M-10: bound the durable queue per session. `queue_max_per_session == 0`
    // means unlimited. Checked before inserting the queue row, message
    // projection or `prompt.queued` event, so a full queue rejects cleanly
    // with 409 `queue_full` and leaves no partial state behind.
    let max_queued = state.config.queue_max_per_session;
    if max_queued > 0 {
        let queued = state
            .store
            .count_queued_prompts(session_id)
            .await
            .map_err(ApiError::from_store)?;
        if queued >= max_queued as i64 {
            return Err(ApiError::conflict(
                "queue_full",
                format!("session {session_id} queue is full (at most {max_queued} queued prompts)"),
            ));
        }
    }

    let command_id = match command_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => id.to_string(),
        None => state.gen_id("cmd"),
    };

    // Persist the queue row first so the durable queue and the `prompt.queued`
    // event never disagree: a broadcast/visible queued prompt is always in DB.
    let stored = state
        .store
        .enqueue_prompt_with_attachments(
            session_id,
            &msg_id,
            &command_id,
            prompt,
            cwd,
            attachments,
            now,
        )
        .await
        .map_err(ApiError::from_store)?;
    let command_id = stored.command_id;

    // User message projection (id = clientMessageId, queued state). The store
    // assigns the session's next monotonic seq (insertion order); when the
    // prompt is later dispatched its projection is re-sequenced past the
    // previous turn's settled assistant messages (see
    // `resequence_queued_prompt`).
    let message = NewMessage {
        id: msg_id.clone(),
        session_id: session_id.clone(),
        // Ignored by `insert_message_next_seq` (seq is allocated in the store).
        seq: 0,
        local_id: explicit_id.clone(),
        role: Some("user".to_string()),
        content: crate::files::user_message_content(prompt, attachments),
        created_at: now,
    };
    if let Err(err) = state.store.insert_message_next_seq(message).await {
        tracing::warn!(error = %err, session_id = %session_id, "failed to project queued user message");
    }
    if let Err(err) = state
        .store
        .set_message_delivery_state(session_id, &msg_id, "queued")
        .await
    {
        tracing::warn!(error = %err, session_id = %session_id, "failed to mark queued message state");
    }

    // Hub event `prompt.queued` (deterministic event id => retries dedupe).
    let event = build_hub_event(
        session_id,
        "prompt.queued",
        &msg_id,
        BerryEventPayload::PromptQueued {
            client_message_id: Some(msg_id.clone()),
            local_id: Some(msg_id.clone()),
            text: Some(prompt.to_string()),
        },
    );
    match append_hub_event_seq(state, session_id, event).await {
        Ok(Some(event_seq)) => {
            if let Err(err) = state
                .store
                .set_message_event_seq(session_id, &msg_id, event_seq)
                .await
            {
                tracing::warn!(error = %err, session_id = %session_id, "failed to place queued prompt on the timeline");
            }
        }
        Ok(None) => {}
        Err(err) => {
            // Roll back the queue row so a later retry can enqueue cleanly.
            if let Err(del_err) = state.store.delete_queued_prompt(session_id, &msg_id).await {
                tracing::warn!(error = %del_err, session_id = %session_id, "failed to roll back queued prompt row");
            }
            return Err(err);
        }
    }
    ledger::enqueue_for_session(
        state,
        session_id,
        session.machine_id.as_deref(),
        &msg_id,
        &command_id,
        now,
    )
    .await;
    crate::queue_wait::sync_prompt_wait_state(state, session_id).await;
    Ok(CommandResponse {
        command_id,
        state: "queued".to_string(),
        error: None,
    })
}

/// Snapshot the session's durably queued prompts in FIFO order.
pub async fn list_queue(state: &AppState, session_id: &str) -> Vec<QueuedPromptDto> {
    match state.store.list_queued_prompts(session_id).await {
        Ok(rows) => rows
            .into_iter()
            .map(|it| QueuedPromptDto {
                client_message_id: it.client_message_id,
                command_id: Some(it.command_id),
                prompt: Some(it.prompt),
                enqueued_at: it.enqueued_at,
            })
            .collect(),
        Err(err) => {
            tracing::warn!(error = %err, session_id = %session_id, "failed to list queued prompts");
            Vec::new()
        }
    }
}

/// Cancel one queued prompt: remove its DB row, project `cancelled`, emit
/// `prompt.cancelled` + broadcast, return `{clientMessageId, state:"cancelled"}`.
///
/// A prompt that is not in the queue but was never taken either is cancelled
/// where it lies ([`cancel_leftover_prompt`]).
pub async fn cancel_queued_prompt(
    state: &AppState,
    session: &SessionRow,
    client_message_id: &str,
) -> Result<QueuedPromptActionResponse, ApiError> {
    let _gate = state.queue_gate.lock().await;
    let session_id = &session.id;
    // Delete first: only the caller that actually removes the row may cancel it.
    let deleted = state
        .store
        .delete_queued_prompt(session_id, client_message_id)
        .await
        .map_err(ApiError::from_store)?;
    if !deleted {
        return cancel_leftover_prompt(state, session_id, client_message_id).await;
    }
    record_prompt_cancelled(state, session_id, client_message_id).await?;
    ledger::on_prompt_cancelled(state, session_id, client_message_id).await;
    crate::queue_wait::sync_prompt_wait_state(state, session_id).await;
    Ok(cancelled_response(client_message_id))
}

/// Cancel every durable queued prompt waiting on `session` (FIFO order).
/// Used when a client sends session-level `cancel` while no turn is active
/// so queued prompts do not stay orphaned waiting to fire.
pub async fn cancel_all_queued_prompts(
    state: &AppState,
    session: &SessionRow,
) -> Result<usize, ApiError> {
    let items = list_queue(state, &session.id).await;
    let mut cancelled = 0usize;
    for item in items {
        match cancel_queued_prompt(state, session, &item.client_message_id).await {
            Ok(_) => cancelled += 1,
            Err(err) if err.status == axum::http::StatusCode::NOT_FOUND => continue,
            Err(err) if err.status == axum::http::StatusCode::CONFLICT => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(cancelled)
}

/// Say of every prompt that reads `queued` with no row in the durable queue
/// that it is `lost` (`Store::mark_orphaned_queued_messages`), and return
/// how many were. Under the queue gate, so no dispatch is mid-way between
/// removing a queue row and marking its prompt.
pub async fn sweep_leftover_prompts(state: &AppState) -> Result<u64, ApiError> {
    let _gate = state.queue_gate.lock().await;
    state
        .store
        .mark_orphaned_queued_messages()
        .await
        .map_err(ApiError::from_store)
}

/// Cancel a prompt that is not in the durable queue but was never taken by an
/// agent: left behind by an import, or by a dispatch cut between removing its
/// queue row and marking it, it can only wait for ever. It is cancelled where
/// it lies, so "cancel this message" always ends in an answer: one cancelled
/// already is answered the same way again, with nothing written a second time.
/// A prompt the agent took and one on its way to a turn right now are not
/// queued (409 `not_queued`).
///
/// Caller must hold `state.queue_gate`, so no dispatch is mid-way.
async fn cancel_leftover_prompt(
    state: &AppState,
    session_id: &str,
    client_message_id: &str,
) -> Result<QueuedPromptActionResponse, ApiError> {
    let row = match state.store.get_message(session_id, client_message_id).await {
        Ok(Some(row)) => row,
        Ok(None) => {
            return Err(ApiError::not_found(
                "queued_prompt_not_found",
                format!("queued prompt {client_message_id} not found"),
            ));
        }
        Err(err) => return Err(ApiError::from_store(err)),
    };
    let not_queued =
        |why: &str| ApiError::conflict("not_queued", format!("prompt {client_message_id} {why}"));
    if row.invoked_at.is_some() || row.delivery_state == "invoked" {
        return Err(not_queued("is not queued"));
    }
    if row.delivery_state == "cancelled" {
        return Ok(cancelled_response(client_message_id));
    }
    if active_turn(state, session_id)
        .await
        .is_some_and(|turn| turn.prompt_message_id.as_deref() == Some(client_message_id))
    {
        return Err(not_queued("is being handed to the agent"));
    }
    record_prompt_cancelled(state, session_id, client_message_id).await?;
    Ok(cancelled_response(client_message_id))
}

/// Project `cancelled` and emit `prompt.cancelled` for a prompt the caller
/// has settled is not going to run.
async fn record_prompt_cancelled(
    state: &AppState,
    session_id: &str,
    client_message_id: &str,
) -> Result<(), ApiError> {
    record_prompt_cancelled_as(state, session_id, client_message_id, None, "user").await
}

/// [`record_prompt_cancelled`], with the page's own `local_id` for the prompt
/// when it has one and saying in `reason` why it is not going to run (`user`
/// when a person took it back).
pub(crate) async fn record_prompt_cancelled_as(
    state: &AppState,
    session_id: &str,
    client_message_id: &str,
    local_id: Option<&str>,
    reason: &str,
) -> Result<(), ApiError> {
    let local_id = local_id.unwrap_or(client_message_id);
    let event = build_hub_event(
        session_id,
        "prompt.cancelled",
        client_message_id,
        BerryEventPayload::PromptCancelled {
            client_message_id: Some(client_message_id.to_string()),
            local_id: Some(local_id.to_string()),
            reason: Some(reason.to_string()),
        },
    );
    append_hub_event(state, session_id, event).await?;
    if let Err(err) = state
        .store
        .set_message_delivery_state(session_id, client_message_id, "cancelled")
        .await
    {
        tracing::warn!(error = %err, session_id = %session_id, "failed to mark cancelled message state");
    }
    Ok(())
}

fn cancelled_response(client_message_id: &str) -> QueuedPromptActionResponse {
    QueuedPromptActionResponse {
        client_message_id: client_message_id.to_string(),
        state: "cancelled".to_string(),
    }
}

/// Steer one queued prompt: read the queued row from the DB, if a turn is
/// active send `hub.command.cancel` (reason `steer`) then immediately dispatch
/// the prompt (`hub.command.prompt`, using the queued item's `commandId`),
/// emit `prompt.steered` + broadcast, project `dispatched`, and return
/// `{clientMessageId, state:"steered"}`.
pub async fn steer_queued_prompt(
    state: &AppState,
    session: &SessionRow,
    client_message_id: &str,
) -> Result<QueuedPromptActionResponse, ApiError> {
    let _gate = state.queue_gate.lock().await;
    let session_id = &session.id;
    let item = match state
        .store
        .find_queued_prompt(session_id, client_message_id)
        .await
        .map_err(ApiError::from_store)?
    {
        Some(item) => item,
        None => return Err(not_in_queue_error(state, session_id, client_message_id).await),
    };

    // A steered prompt is dispatched immediately, so an online runner is
    // required; when unavailable the queue is left untouched.
    let (_, runner) = runner_for_session(state, session).await?;

    // Berry 2.1 (`RC-P1` P1): attempt live `hub.steer` for ANY active turn on
    // a steer-capable runner (not limited to `dsh`); adapters that do not
    // support in-turn steering return an error and fall back honestly to the
    // cancel-and-dispatch path below.
    let steer_runner = if active_turn(state, session_id).await.is_some() {
        Some(runner_for_session(state, session).await?)
    } else {
        None
    };
    // Truthful gate (G2/G6): `hub.steer` is tried only when the session's
    // flavor passes its metadata gate, the runner's adapter for that flavor
    // implements steering, and it advertises `hub.steer`.
    let flavor =
        berry_protocol::session_agent_flavor(session.agent.as_deref(), session.metadata.as_ref());
    let metadata_allows_steer = berry_protocol::flavor_spec(&flavor).is_none_or(|spec| {
        berry_protocol::session_steering_allowed(spec, session.metadata.as_ref())
    });
    if let Some((_, handle)) = steer_runner
        && handle.can_steer_for(Some(&flavor))
        && metadata_allows_steer
    {
        let deleted = state
            .store
            .delete_queued_prompt(session_id, client_message_id)
            .await
            .map_err(ApiError::from_store)?;
        if !deleted {
            return Err(not_in_queue_error(state, session_id, client_message_id).await);
        }
        let steer = runner_request(
            state,
            &handle,
            methods::HUB_STEER,
            serde_json::json!({"sessionId": session_id, "prompt": item.prompt}),
            std::time::Duration::from_secs(5),
        )
        .await;
        match steer {
            Ok(_) => {
                if let Err(err) = state
                    .store
                    .resequence_queued_prompt(session_id, client_message_id)
                    .await
                {
                    tracing::warn!(
                        error = %err,
                        session_id = %session_id,
                        "failed to re-sequence steered prompt projection"
                    );
                }
                let event = build_hub_event(
                    session_id,
                    "prompt.steered",
                    &item.client_message_id,
                    BerryEventPayload::PromptSteered {
                        client_message_id: Some(item.client_message_id.clone()),
                        local_id: Some(item.client_message_id.clone()),
                    },
                );
                if let Err(err) = append_hub_event(state, session_id, event).await {
                    tracing::warn!(
                        error = %err,
                        session_id = %session_id,
                        "the steered prompt reached the agent but its event could not be recorded"
                    );
                }
                if let Err(err) = state
                    .store
                    .set_message_delivery_state(session_id, &item.client_message_id, "dispatched")
                    .await
                {
                    tracing::warn!(
                        error = %err,
                        session_id = %session_id,
                        "failed to mark steered message state"
                    );
                }
                ledger::on_prompt_steered_into_turn(state, session_id, &item.client_message_id)
                    .await;
                return Ok(QueuedPromptActionResponse {
                    client_message_id: item.client_message_id,
                    state: "steered".to_string(),
                });
            }
            Err(err) => {
                tracing::debug!(
                    session_id = %session_id,
                    error = %err.code,
                    "runner cannot steer mid-turn; cancelling and starting a new turn"
                );
                restore_queue_row(state, &item, session_id).await;
            }
        }
    }

    // Remove the row from the durable queue. `false` means it was concurrently
    // dispatched/cancelled elsewhere -> existing not-queued errors.
    let deleted = state
        .store
        .delete_queued_prompt(session_id, client_message_id)
        .await
        .map_err(ApiError::from_store)?;
    if !deleted {
        return Err(not_in_queue_error(state, session_id, client_message_id).await);
    }

    // Move the steered prompt's projection after the timeline already settled
    // (e.g. the superseded turn's assistant messages) and ahead of the prompts
    // still queued behind it.
    if let Err(err) = state
        .store
        .resequence_queued_prompt(session_id, client_message_id)
        .await
    {
        tracing::warn!(error = %err, session_id = %session_id, "failed to re-sequence steered prompt projection");
    }

    let active_before = active_turn(state, session_id).await;
    let cancel_command_id = active_before.as_ref().map(|_| state.gen_id("cmd"));
    let old_turn_id = active_before.as_ref().and_then(|a| a.turn_id.clone());
    if cancel_command_id.is_some() {
        // The client asked for this stop (the steer's cancel): the ending of
        // the turn being cancelled is not told of.
        note_client_stopped_turn(state, session_id, old_turn_id.clone());
    }
    let (turn_number, turn_id) = crate::http::next_turn_identity(state, session_id).await;

    // Build the cancel frame before touching active tracking so a serialization
    // failure can just restore the queue row.
    let cancel_frame = match &cancel_command_id {
        Some(cancel_id) => {
            let params = CancelCommandParams {
                command_id: cancel_id.clone(),
                session_id: session_id.clone(),
                reason: Some("steer".to_string()),
                turn_id: old_turn_id.clone(),
            };
            match serde_json::to_value(&params) {
                Ok(value) => Some(notification(methods::HUB_COMMAND_CANCEL, value)),
                Err(_) => {
                    restore_queue_row(state, &item, session_id).await;
                    return Err(ApiError::internal("failed to serialize command params"));
                }
            }
        }
        None => None,
    };

    // Install the active placeholder and remember the superseded turn BEFORE
    // sending any frame, so the runner's events classify correctly even when
    // its old `turn.ended` arrives after the new `turn.started`.
    {
        let mut guard = state.active_turns.write().await;
        guard.insert(
            session_id.clone(),
            ActiveTurn {
                turn_id: Some(turn_id.clone()),
                started_at_ms: 0,
                waiting_since_ms: now_ms(),
                machine_id: session.machine_id.clone().filter(|m| !m.trim().is_empty()),
                command_id: Some(item.command_id.clone()),
                prompt_message_id: Some(item.client_message_id.clone()),
                started: false,
                conn_id: Some(runner.conn_id),
            },
        );
    }
    if let Some(old_id) = old_turn_id.clone() {
        let mut stale = state.stale_turns.write().await;
        stale.entry(session_id.clone()).or_default().push(old_id);
    }
    sync_active_turn(state, session_id).await;
    state.note_handed_out(session_id, &turn_id, &item.client_message_id);

    // 1. Cancel the currently running turn (reason `steer`).
    if let Some(frame) = &cancel_frame {
        if let Err(err) = send_command_frame(&runner.tx, frame).await {
            forget_client_stopped_turn(state, session_id);
            restore_active(
                state,
                session_id,
                active_before.clone(),
                old_turn_id.as_deref(),
            )
            .await;
            restore_queue_row(state, &item, session_id).await;
            return Err(err);
        }
        ledger::retire_steered_turn_job(state, session_id).await;
    }

    // 2. Append `prompt.steered` + broadcast BEFORE sending the prompt so its
    //    seq precedes the new turn's events.
    let event = build_hub_event(
        session_id,
        "prompt.steered",
        &item.client_message_id,
        BerryEventPayload::PromptSteered {
            client_message_id: Some(item.client_message_id.clone()),
            local_id: Some(item.client_message_id.clone()),
        },
    );
    if let Err(err) = append_hub_event(state, session_id, event).await {
        restore_active(state, session_id, active_before, old_turn_id.as_deref()).await;
        restore_queue_row(state, &item, session_id).await;
        return Err(err);
    }
    let steered_state = if runner_awaits_prompt_receipt(state, session).await {
        "sent"
    } else {
        "dispatched"
    };
    if let Err(err) = state
        .store
        .set_message_delivery_state(session_id, &item.client_message_id, steered_state)
        .await
    {
        tracing::warn!(error = %err, session_id = %session_id, "failed to mark steered message state");
    }

    // 3. Dispatch the steered prompt with the queued item's commandId.
    let params = PromptCommandParams {
        command_id: item.command_id.clone(),
        session_id: session_id.clone(),
        prompt: item.prompt.clone(),
        client_message_id: Some(item.client_message_id.clone()),
        // H-01: always the session's own cwd (never the client-supplied one
        // persisted in the queue row).
        cwd: session_cwd(session),
        attachments: crate::files::with_download_grants(state, &item.attachments),
        session: match prompt_session_info(state, session, &item.command_id).await {
            Ok(stated) => Some(stated),
            Err(err) => {
                restore_active(state, session_id, active_before, old_turn_id.as_deref()).await;
                restore_queue_row(state, &item, session_id).await;
                return Err(err);
            }
        },
        turn_number: Some(turn_number),
        turn_id: Some(turn_id.clone()),
    };
    let frame = match serde_json::to_value(&params) {
        Ok(value) => notification(methods::HUB_COMMAND_PROMPT, value),
        Err(_) => {
            restore_active(state, session_id, active_before, old_turn_id.as_deref()).await;
            restore_queue_row(state, &item, session_id).await;
            return Err(ApiError::internal("failed to serialize command params"));
        }
    };
    ledger::offer_steered_prompt(state, session_id, &item, &turn_id, runner.conn_id).await;
    if let Err(err) = send_command_frame(&runner.tx, &frame).await {
        // Roll back the durable queue row (original queue_id => still the head),
        // the active bookkeeping, and tell clients the prompt is queued again.
        restore_queue_row(state, &item, session_id).await;
        restore_active(state, session_id, active_before, old_turn_id.as_deref()).await;
        ledger::on_prompt_requeued(state, session_id, &item.client_message_id).await;
        if let Err(state_err) = state
            .store
            .set_message_delivery_state(session_id, &item.client_message_id, "queued")
            .await
        {
            tracing::warn!(error = %state_err, session_id = %session_id, "failed to revert steered message state");
        }
        let retry = build_hub_event(
            session_id,
            "prompt.requeued",
            &item.client_message_id,
            BerryEventPayload::PromptRequeued {
                client_message_id: Some(item.client_message_id.clone()),
                local_id: Some(item.client_message_id.clone()),
                reason: Some("runner_unavailable".to_string()),
            },
        );
        if let Err(event_err) = append_hub_event(state, session_id, retry).await {
            tracing::warn!(error = %event_err, session_id = %session_id, "failed to append prompt.requeued");
        }
        return Err(err);
    }

    if let Some(cancel_id) = &cancel_command_id {
        record_command(state, cancel_id, session_id, "cancel").await;
    }
    record_command(state, &item.command_id, session_id, "prompt").await;

    Ok(QueuedPromptActionResponse {
        client_message_id: item.client_message_id,
        state: "steered".to_string(),
    })
}

/// Apply turn lifecycle events (`turn.started` / `turn.ended`) from a runner
/// batch in order, then dispatch the next queued prompt for every session that
/// became idle. Acquires `queue_gate`; call after the `runner.event` response
/// has been sent so the runner sees its response before any new command.
pub async fn handle_turn_end_transitions(state: &AppState, turn_events: &[(String, BerryEvent)]) {
    if turn_events.is_empty() {
        return;
    }
    let _gate = state.queue_gate.lock().await;
    let mut cleared: HashSet<String> = HashSet::new();
    for (session_id, event) in turn_events {
        if matches!(event.payload, BerryEventPayload::TurnStarted { .. }) {
            crate::session_tasks::note_turn_started(state, session_id);
        }
        if observe_turn_event(state, session_id, event).await {
            cleared.insert(session_id.clone());
        }
    }
    for session_id in cleared {
        dispatch_next_queued_locked(state, &session_id).await;
    }
}

/// Dispatch the durable queue head to the session's online runner.
/// Leaves the queue untouched when there is no online runner (retried on
/// `runner.hello`).
/// Every 30 seconds, hand the head of every session with durable queued
/// prompts to its runner when one is online and no turn is active. The
/// event-driven paths (turn end, steer, cancel, hello) dispatch at once;
/// this covers what they cannot see — a process that died between removing
/// the queue row and the runner taking the prompt, a lost event, a runner
/// that came back without a hello replay — so a prompt can never sit in the
/// queue with an idle session and an online runner.
pub fn spawn_queue_reconciler(state: AppState) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            let sessions = match state.store.sessions_with_queued_prompts().await {
                Ok(sessions) => sessions,
                Err(err) => {
                    tracing::warn!(error = %err, "queue reconciler could not list sessions with queued prompts");
                    continue;
                }
            };
            crate::turn_ledger::renew_online_machine_leases(&state).await;
            for session_id in sessions {
                if active_turn(&state, &session_id).await.is_none() {
                    dispatch_next_queued(&state, &session_id).await;
                }
            }
            crate::queue_wait::sweep_prompt_wait_states(&state).await;
        }
    });
}

/// Schedule `session_id`'s machine — the single hub-side admission point.
/// Caller holds `queue_gate`.
pub(crate) async fn dispatch_next_queued_locked(state: &AppState, session_id: &str) {
    let machine_id = match state.store.get_session(session_id).await {
        Ok(Some(session)) => session
            .machine_id
            .filter(|machine| !machine.trim().is_empty()),
        Ok(None) => None,
        Err(err) => {
            tracing::warn!(error = %err, session_id, "queued dispatch session lookup failed");
            None
        }
    };
    if let Some(machine_id) = machine_id {
        crate::machine_admission::schedule_machine_locked(state, &machine_id).await;
    }
}

pub async fn dispatch_next_queued(state: &AppState, session_id: &str) {
    let _gate = state.queue_gate.lock().await;
    dispatch_next_queued_locked(state, session_id).await;
}

/// Hand out what the sessions of `machine_id` have in their queues — each
/// one that is idle and has a runner to take it. What a connection is given
/// once it has said its offline spool is drained
/// (`ws_runner::handle_spool_drained`): until then it was handed nothing, and
/// what the settling put back is at the head of these queues.
///
/// Caller must hold `state.queue_gate`, and must have taken the connection
/// out of `awaiting_spool_drain` under the same hold: a prompt posted while
/// the connection was still waiting is queued under the gate, on a look at
/// that map — taken after it, under one hold, nothing can be queued for a
/// connection this has already looked at (it was, and sat for the
/// reconciler's next round: 2026-12-29).
pub async fn dispatch_machine_queues_locked(state: &AppState, machine_id: &str) {
    crate::machine_admission::schedule_machine_locked(state, machine_id).await;
}

/// Peek the head, confirm an online runner exists, then remove the head from
/// the DB and dispatch it. Peeking before the destructive step keeps the queue
/// intact when no runner is online; the removal is confirmed by
/// `delete_queued_prompt` returning `true` (if a concurrent cancel/steer took
/// the row first, we simply re-read the new head).
///
/// This is the one place a queued prompt becomes a command, and the one rule
/// it keeps is that a prompt an agent took already is not handed out again,
/// whatever row is left of it (`Store::message_invoked`).
///
/// The machine admission scheduler calls this once per chosen session after
/// reserving capacity; it does not itself look at the machine's other
/// sessions or at their free slots.
pub(crate) async fn dispatch_session_head_locked(
    state: &AppState,
    session_id: &str,
    expected_prompt_message_id: Option<&str>,
) {
    loop {
        // Never dispatch while a turn is active.
        if active_turn(state, session_id).await.is_some() {
            return;
        }
        let item = match state.store.peek_next_queued_prompt(session_id).await {
            Ok(Some(item)) => item,
            Ok(None) => return,
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "queued head lookup failed");
                return;
            }
        };
        if expected_prompt_message_id.is_some_and(|expected| item.client_message_id != expected) {
            tracing::debug!(
                session_id,
                "ledger-selected queue head differs from the durable queue head"
            );
            return;
        }
        // An agent took this prompt already, and a row is left all the same:
        // one put back when its connection went, which the runner had in fact
        // accepted — the receipt was lost with the connection — and whose
        // turn the hub has heard of since. Nothing runs a prompt twice: the
        // row goes, and the queue moves on.
        match state
            .store
            .message_invoked(session_id, &item.client_message_id)
            .await
        {
            Ok(false) => {}
            Ok(true) => {
                match state
                    .store
                    .delete_queued_prompt(session_id, &item.client_message_id)
                    .await
                {
                    Ok(true) => tracing::info!(
                        session_id,
                        client_message_id = %item.client_message_id,
                        "a queued prompt an agent took already is not handed out again"
                    ),
                    Ok(false) => {}
                    Err(err) => {
                        tracing::warn!(error = %err, session_id, client_message_id = %item.client_message_id, "a queued prompt an agent took already could not be taken off the queue");
                        return;
                    }
                }
                continue;
            }
            Err(err) => {
                tracing::warn!(error = %err, session_id, client_message_id = %item.client_message_id, "could not tell whether a queued prompt was taken already; nothing is handed out");
                return;
            }
        }
        let session = match state.store.get_session(session_id).await {
            Ok(Some(session)) => session,
            Ok(None) => {
                tracing::warn!(session_id = %session_id, "queued prompt skipped: session not found");
                return;
            }
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "queued dispatch session lookup failed");
                return;
            }
        };
        // No online runner: keep the prompt queued (runner.hello retries dispatch).
        let Ok((_, runner)) = runner_for_session(state, &session).await else {
            return;
        };
        // A runner that has not said yet that its offline spool is drained
        // is handed nothing. What it did while apart is still on its way —
        // among it the turn that may have taken a prompt this hub has back in
        // the queue — and the settling that follows that signal is what
        // decides what is really left to run. Until then the queue waits, as
        // when the machine is away (`dispatch_machine_queues_locked` hands it
        // out).
        if state.is_replaying_spool(runner.conn_id)
            || session
                .machine_id
                .as_deref()
                .is_some_and(|m| state.is_machine_draining(m))
        {
            return;
        }
        let (turn_number, turn_id) = crate::http::next_turn_identity(state, session_id).await;
        let params = PromptCommandParams {
            command_id: item.command_id.clone(),
            session_id: session_id.to_string(),
            prompt: item.prompt.clone(),
            client_message_id: Some(item.client_message_id.clone()),
            // H-01: always the session's own cwd (never the client-supplied
            // one persisted in the queue row).
            cwd: session_cwd(&session),
            attachments: crate::files::with_download_grants(state, &item.attachments),
            session: match prompt_session_info(state, &session, &item.command_id).await {
                Ok(stated) => Some(stated),
                Err(err) => {
                    // Nothing was removed yet: the prompt stays queued until
                    // the session's model can be reached again.
                    tracing::error!(session_id, error = %err, "queued prompt not dispatched: the session's model cannot be reached");
                    return;
                }
            },
            turn_number: Some(turn_number),
            turn_id: Some(turn_id.clone()),
        };
        let frame = match serde_json::to_value(&params) {
            Ok(value) => notification(methods::HUB_COMMAND_PROMPT, value),
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "failed to serialize queued prompt frame");
                return;
            }
        };

        // Remove the head we just peeked. `false` => someone else (concurrent
        // cancel/steer/pop) removed it: re-read the queue and try the new head.
        match state
            .store
            .delete_queued_prompt(session_id, &item.client_message_id)
            .await
        {
            Ok(true) => {}
            Ok(false) => continue,
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "failed to pop queued prompt");
                return;
            }
        }

        // Re-sequence the dispatched prompt's projection before broadcasting
        // `prompt.consumed`: queued prompts were projected at enqueue time, so
        // this moves the head past the just-settled assistant messages of the
        // previous turn while keeping the remaining queued prompts behind it.
        if let Err(err) = state
            .store
            .resequence_queued_prompt(session_id, &item.client_message_id)
            .await
        {
            tracing::warn!(error = %err, session_id = %session_id, "failed to re-sequence dispatched queued prompt");
        }

        // Durable ledger expand window: offer the queued job under a fresh
        // lease alongside the legacy ActiveTurn placeholder.
        ledger::offer_queued(state, session_id, &item, &turn_id, runner.conn_id).await;
        // Remembered past the placeholder: should its connection go and the
        // prompt come back as never accepted, the turn's `turn.started` —
        // heard later, in a replay — still says which prompt it runs.
        state.note_handed_out(session_id, &turn_id, &item.client_message_id);
        // Install the active placeholder under the gate.
        {
            let mut guard = state.active_turns.write().await;
            guard.insert(
                session_id.to_string(),
                ActiveTurn {
                    turn_id: Some(turn_id),
                    started_at_ms: 0,
                    waiting_since_ms: now_ms(),
                    machine_id: session.machine_id.clone().filter(|m| !m.trim().is_empty()),
                    command_id: Some(item.command_id.clone()),
                    prompt_message_id: Some(item.client_message_id.clone()),
                    started: false,
                    conn_id: Some(runner.conn_id),
                },
            );
        }
        sync_active_turn(state, session_id).await;

        // `prompt.consumed` is appended before the prompt frame so its seq
        // precedes any `turn.started` emitted for this prompt.
        let event = build_hub_event(
            session_id,
            "prompt.consumed",
            &item.client_message_id,
            BerryEventPayload::PromptConsumed {
                client_message_id: Some(item.client_message_id.clone()),
                local_id: Some(item.client_message_id.clone()),
            },
        );
        if let Err(err) = append_hub_event(state, session_id, event).await {
            tracing::warn!(error = %err, session_id = %session_id, "failed to append prompt.consumed");
        }
        crate::queue_wait::sync_prompt_wait_state(state, session_id).await;
        // Mark the projection `dispatched` before the runner (and therefore any
        // observer) can see the prompt command.
        let dispatched_state = if runner_awaits_prompt_receipt(state, &session).await {
            "sent"
        } else {
            "dispatched"
        };
        if let Err(err) = state
            .store
            .set_message_delivery_state(session_id, &item.client_message_id, dispatched_state)
            .await
        {
            tracing::warn!(error = %err, session_id = %session_id, "failed to mark dispatched message state");
        }

        if let Err(err) = send_command_frame(&runner.tx, &frame).await {
            tracing::warn!(error = %err, session_id = %session_id, "failed to send queued prompt; re-queueing");
            // Restore the row at its original queue_id so it stays the head.
            restore_queue_row(state, &item, session_id).await;
            {
                let mut guard = state.active_turns.write().await;
                let ours = guard
                    .get(session_id)
                    .map(|a| {
                        !a.started && a.command_id.as_deref() == Some(item.command_id.as_str())
                    })
                    .unwrap_or(false);
                if ours {
                    guard.remove(session_id);
                }
            }
            sync_active_turn(state, session_id).await;
            ledger::on_prompt_requeued(state, session_id, &item.client_message_id).await;
            if let Err(state_err) = state
                .store
                .set_message_delivery_state(session_id, &item.client_message_id, "queued")
                .await
            {
                tracing::warn!(error = %state_err, session_id = %session_id, "failed to revert queued message state");
            }
            let retry = build_hub_event(
                session_id,
                "prompt.requeued",
                &item.client_message_id,
                BerryEventPayload::PromptRequeued {
                    client_message_id: Some(item.client_message_id.clone()),
                    local_id: Some(item.client_message_id.clone()),
                    reason: Some("runner_unavailable".to_string()),
                },
            );
            if let Err(event_err) = append_hub_event(state, session_id, retry).await {
                tracing::warn!(error = %event_err, session_id = %session_id, "failed to append prompt.requeued");
            }
            return;
        }

        record_command(state, &item.command_id, session_id, "prompt").await;
        return;
    }
}

/// Clear active/stale turn tracking for every session owned by
/// `machine_id` when the connection `conn_id` goes — unless that connection
/// is no longer the machine's: a newer one may have registered meanwhile and
/// reported, in its hello, the turns it still runs.
pub async fn clear_machine_active_turns_if_current(
    state: &AppState,
    machine_id: &str,
    conn_id: u64,
    keeps_turns: bool,
) {
    let left = {
        let _gate = state.queue_gate.lock().await;
        let still_current = state
            .runners
            .read()
            .await
            .get(machine_id)
            .map(|h| h.conn_id == conn_id)
            .unwrap_or(false);
        if !still_current {
            return;
        }
        let mut left = Vec::new();
        for session_id in machine_session_ids(state, machine_id).await {
            let mut active = state.active_turns.write().await;
            if let Some(turn) = active.remove(&session_id) {
                left.push((session_id.clone(), turn));
            }
            drop(active);
            state.stale_turns.write().await.remove(&session_id);
        }
        left
    };
    if keeps_turns {
        // The runner keeps its turns across a connection: its next hello
        // says which, and they are put back then; one it does not name is
        // ended — with the runner that ran it.
        let now = now_ms();
        state
            .suspended_turns
            .write()
            .await
            .extend(left.into_iter().map(|(session_id, turn)| {
                (
                    session_id,
                    SuspendedTurn {
                        turn,
                        since_ms: now,
                    },
                )
            }));
    }
    // A runner that speaks nothing of its turns gets the old treatment: nothing
    // of them is waited for, and none is ended here — what its next life does
    // not run, `end_turns_the_runner_no_longer_runs` ends once it is back.
}

/// How long a turn whose runner's connection went away waits for that runner
/// to come back and say it still runs it.
pub const SUSPENDED_TURN_MAX_MS: i64 = 10 * 60 * 1000;

/// End turns from the hub's side: no runner will report them again. The
/// agent's process went with its runner, so no `turn.ended` of the turn's
/// own is coming — and without one every reader keeps the turn's open
/// stream open for good. The event says what happened (`outcome: "error"`,
/// `stopReason` = `reason`); the prompts queued behind a turn stay where
/// they are, for the machine's next runner. Takes no queue lock: callers
/// run the queue's own next steps.
async fn end_turns(state: &AppState, turns: Vec<(String, ActiveTurn)>, reason: &str, said: &str) {
    end_turns_as(state, turns, "error", reason, said).await;
}

/// End turns from the hub's side with an explicit outcome: `error` carries
/// `said` as its error text; `cancelled` is a user stop that could not reach
/// an offline runner.
pub(crate) async fn end_turns_as(
    state: &AppState,
    turns: Vec<(String, ActiveTurn)>,
    outcome: &str,
    reason: &str,
    said: &str,
) {
    let mut ended: Vec<(String, BerryEvent)> = Vec::new();
    for (session_id, turn) in turns {
        let now = now_ms();
        let mut event = build_hub_event(
            &session_id,
            "turn.ended",
            &format!(
                "turn-ended:{reason}:{now}:{}",
                turn.turn_id.clone().unwrap_or_default()
            ),
            BerryEventPayload::TurnEnded {
                outcome: outcome.to_string(),
                stop_reason: Some(reason.to_string()),
                num_turns: None,
                duration_ms: Some((now - turn.started_at_ms).max(0)),
                error: (outcome == "error").then(|| said.to_string()),

                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
            },
        );
        event.turn_id = turn.turn_id.clone();
        match append_hub_turn_event(state, &session_id, event).await {
            Ok(Some(event)) => ended.push((session_id, event)),
            Ok(None) => {}
            Err(err) => tracing::warn!(
                error = %err,
                session_id = %session_id,
                reason,
                "failed to end a turn its runner left"
            ),
        }
    }
    if ended.is_empty() {
        return;
    }
    handle_turn_end_transitions(state, &ended).await;
    for (session_id, event) in &ended {
        state.receipts.turn_arrived(state, session_id, event);
    }
    for (session_id, _) in &ended {
        dispatch_next_queued(state, session_id).await;
    }
}

/// End a session's active turn from the hub's side, whatever became of the
/// runner that ran it — for a session its owner is done with (it is being
/// deleted): nothing is dispatched after it, and its runner's own word of
/// the turn, if it comes, finds nothing to end.
pub async fn abandon_active_turn(state: &AppState, session_id: &str, reason: &str) {
    let turn = state.active_turns.write().await.remove(session_id);
    state.stale_turns.write().await.remove(session_id);
    if let Some(turn) = turn {
        end_turns(
            state,
            vec![(session_id.to_string(), turn)],
            reason,
            "the session was deleted while its turn ran; the turn is over",
        )
        .await;
    }
}

/// Stop a session's active turn when its machine's runner is offline: the
/// hub is the only one left to end it. The turn's end is a user stop
/// (`cancelled`), not a failure, and no runner receipt is awaited; the cancel
/// command is settled by the caller.
pub async fn cancel_active_turn_offline(state: &AppState, session_id: &str) {
    let turn = state.active_turns.write().await.remove(session_id);
    state.stale_turns.write().await.remove(session_id);
    if let Some(turn) = turn {
        end_turns_as(
            state,
            vec![(session_id.to_string(), turn)],
            "cancelled",
            "cancelled",
            "cancelled while the runner was offline",
        )
        .await;
    }
}

/// Settle a hub-recorded command's ledger row without a runner receipt (the
/// hub itself performed it, e.g. an offline cancel).
pub(crate) async fn finish_command_locally(
    state: &AppState,
    command_id: &str,
    result_state: &str,
    error: Option<&berry_protocol::RpcError>,
) {
    let error_json = error.and_then(|e| serde_json::to_string(e).ok());
    let res = sqlx::query(
        "UPDATE commands SET state = ?, error = ?, updated_at = ? WHERE command_id = ?",
    )
    .bind(result_state)
    .bind(&error_json)
    .bind(now_ms())
    .bind(command_id)
    .execute(state.store.pool())
    .await;
    if let Err(err) = res {
        tracing::warn!(error = %err, command_id = %command_id, "failed to settle a locally handled command");
    }
}

// A turn whose runner's connection went away is not ended by a timer:/// A turn whose runner's connection went away is not ended by a timer: a
// real long turn (a workflow running for hours) can outlive any fixed
// silence. It stays suspended until the runner comes back and reports
// whether it still runs it ([`end_turns_the_runner_no_longer_runs`]) — or
// until the person stops it or deletes the session. This used to cut turns
// after [`SUSPENDED_TURN_MAX_MS`] and is deliberately gone; the state stays
// for the hello reconciliation to consume.

/// Mark every non-terminal background task of `machine_id`'s sessions as lost
/// (the legacy session cache cleared `backgroundTasks` on process death /
/// session end). Each task gets a hub `background.lost{reason}` event
/// appended+broadcast, so the event log, `session_state` projection and live
/// clients stay in agreement. `turn.ended` deliberately does **not** mark
/// background tasks lost: how each one ended is the runner's to report (it
/// flushes the open ones itself when its turn or process ends).
///
/// `alive` names the sessions whose turns the runner says it is still
/// running: their tasks are left to the turn that owns them. The tasks of
/// every other session go — a runner's background tasks are its processes'
/// work, and the runner that comes back without a turn has no work of that
/// turn left.
pub async fn mark_runner_background_lost(
    state: &AppState,
    machine_id: &str,
    alive: &[String],
    reason: &str,
) {
    for session_id in machine_session_ids(state, machine_id).await {
        if alive.iter().any(|id| id == &session_id) {
            continue;
        }
        let projection = match state.store.get_session_state(&session_id).await {
            Ok(Some(projection)) => projection,
            Ok(None) => continue,
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "failed to read session_state for background.lost");
                continue;
            }
        };
        for task in projection.background {
            if matches!(
                task.status.as_str(),
                "completed" | "failed" | "cancelled" | "lost"
            ) {
                continue;
            }
            let event = build_hub_event(
                &session_id,
                "background.lost",
                &format!(
                    "bg-lost:{reason}:{machine_id}:{}:{}",
                    task.task_id,
                    now_ms()
                ),
                BerryEventPayload::BackgroundLost {
                    task_id: task.task_id.clone(),
                    reason: Some(reason.to_string()),
                },
            );
            if let Err(err) = append_hub_event(state, &session_id, event).await {
                tracing::warn!(
                    error = %err,
                    session_id = %session_id,
                    task_id = %task.task_id,
                    reason = %reason,
                    "failed to append background.lost for the runner"
                );
            }
        }
    }
}

/// How long after a runner's hello the hub waits before ending the turns it
/// did not report: the spool of what happened while they were apart is
/// replayed in the first moments after hello, and a turn that ended in
/// between ends by its own word.
pub const RUNNER_TURNS_SETTLE_DELAY_SECS: u64 = 10;

/// End the turns a runner that came back no longer runs, and take back the
/// prompts no agent ever took.
///
/// A restarted runner's turns went with its process, and it says so itself by
/// reporting none of them. Nothing is left that would write their
/// `turn.ended`, so without this the session would sit mid-turn for ever: the
/// page would show it thinking, and a task that sent the prompt would wait to
/// be taken until its deadline, then give the run up. The hub writes the end
/// here, as the failure it was, and takes back every prompt of the session
/// handed out before the runner connected (`connected_at`) that no agent ever
/// took — except the one the connection itself holds. A person's prompt among
/// them goes back to the head of the queue and is handed out again: nothing
/// ran it, so nothing is lost and nothing runs twice. A task's is cancelled
/// where it lies, for the task sends its prompt again by itself
/// ([`take_back_untaken_prompts`]). The same is done for a session whose
/// record holds no turn and yet has such a prompt out — handed to the
/// runner, which went before the agent began, so no `turn.started` was ever
/// written — only while the prompt is less than
/// [`UNTAKEN_PROMPT_MAX_AGE_MS`] old.
///
/// `running` names the sessions whose turns the runner says it is still
/// running; they are not touched. Neither is what went to `conn_id` — the
/// connection whose hello (or spool-drained signal) this answers: a turn
/// handed to it after it registered or reported by it, and the prompt that
/// turn is on its way with. This runs a moment after the hello (until the
/// spool is drained), and a prompt is handed out the moment the machine is
/// online — on that very hello, when one waited in the queue while the
/// machine was away. Such a turn used to be ended here as if the runner that
/// runs it had gone, and such a prompt — made before the hello that hands it
/// out — was taken for a leftover of the connection before, put back, and
/// run a second time when its first run ended (both 2026-12-29). What a
/// live connection holds is known by the connection that holds it
/// ([`ActiveTurn::conn_id`], [`ActiveTurn::prompt_message_id`]), not by when
/// the prompt was made.
pub async fn end_turns_the_runner_no_longer_runs(
    state: &AppState,
    machine_id: &str,
    running: &[String],
    connected_at: i64,
    conn_id: Option<u64>,
) {
    let reason = "runner_restarted";
    let since = now_ms() - UNTAKEN_PROMPT_MAX_AGE_MS;
    let mut ended: Vec<(String, BerryEvent)> = Vec::new();
    for session_id in machine_session_ids(state, machine_id).await {
        if running.iter().any(|id| id == &session_id) {
            continue;
        }
        // What the connection holds of this session, if anything: the prompt
        // on its way to an agent, or the turn that runs one.
        let own = match conn_id {
            Some(conn_id) => state
                .active_turns
                .read()
                .await
                .get(&session_id)
                .filter(|turn| turn.conn_id == Some(conn_id))
                .cloned(),
            None => None,
        };
        let held = own
            .as_ref()
            .and_then(|turn| turn.prompt_message_id.as_deref());
        let turn = match state.store.get_session_state(&session_id).await {
            Ok(Some(projection)) => projection.active_turn,
            Ok(None) => None,
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "failed to read session_state for the runner's turns");
                continue;
            }
        };
        let turn = turn.filter(|_| own.is_none());
        let Some(turn) = turn else {
            // No turn stands in the session's record that another connection
            // left — none at all, or the connection's own. A prompt handed to
            // a runner that went before the agent began may still be out: it
            // is taken back all the same; the connection's own stays.
            take_back_untaken_prompts(state, &session_id, connected_at, since, held).await;
            continue;
        };
        let now = now_ms();
        let turn_id = turn.turn_id.clone();
        let mut event = build_hub_event(
            &session_id,
            "turn.ended",
            &format!("turn-ended:{reason}:{machine_id}:{turn_id}:{now}"),
            BerryEventPayload::TurnEnded {
                outcome: "failed".to_string(),
                stop_reason: Some(reason.to_string()),
                num_turns: None,
                duration_ms: turn.started_at.map(|started| now.saturating_sub(started)),
                error: Some(reason.to_string()),

                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
            },
        );
        if !turn_id.is_empty() {
            event.turn_id = Some(turn_id.clone());
        }
        match append_hub_turn_event(state, &session_id, event).await {
            Ok(Some(event)) => ended.push((session_id.clone(), event)),
            Ok(None) => {}
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, turn_id = %turn_id, "failed to end the turn a restarted runner left");
                continue;
            }
        }
        tracing::info!(
            session_id = %session_id,
            turn_id = %turn_id,
            machine_id = %machine_id,
            "a turn the runner that came back no longer runs is ended"
        );
        take_back_untaken_prompts(state, &session_id, connected_at, since, held).await;
    }
    if !ended.is_empty() {
        handle_turn_end_transitions(state, &ended).await;
        for (session_id, event) in &ended {
            state.receipts.turn_arrived(state, session_id, event);
        }
        for (session_id, _) in &ended {
            dispatch_next_queued(state, session_id).await;
        }
    }
}

/// How old a prompt no agent took may be and still be handed out again when
/// the runner comes back: a day. An older one is left where it lies — what a
/// person meant a day ago they may no longer.
pub const UNTAKEN_PROMPT_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
