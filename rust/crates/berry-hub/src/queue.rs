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
    AttachmentRef, BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, CancelCommandParams,
    Channel, CommandResponse, EventIdInput, EventSource, Origin, PromptCommandParams,
    QueuedPromptActionResponse, QueuedPromptDto, RunnerActiveTurn, SourceKind, derive_event_id,
    methods,
};
use berry_store::{NewMessage, QueuedPromptRow, SessionRow};
use sqlx::Row;

use crate::error::ApiError;
use crate::http::{
    prompt_session_info, record_command, runner_for_session, send_command_frame, session_cwd,
};
use crate::state::{ActiveTurn, AppState, SuspendedTurn, broadcast_event, now_ms, runner_request};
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
async fn record_prompt_cancelled_as(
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

    // DSH can take a prompt into the running turn's next step instead of
    // cancelling the turn (its sidecar bridge exposes agent.steer). Try that
    // first when the session is on DSH and a turn is active; a runner that
    // cannot steer answers an error and the old cancel-and-prompt path below
    // still runs. The hub's active turn and its identity stay unchanged.
    let steer_runner = if session.agent.as_deref() == Some("dsh")
        && active_turn(state, session_id).await.is_some()
    {
        Some(runner_for_session(state, session).await?)
    } else {
        None
    };
    if let Some((_, handle)) = steer_runner
        && handle.steers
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
    let now = now_ms();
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
                started_at_ms: now,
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
    if let Some(frame) = &cancel_frame
        && let Err(err) = send_command_frame(&runner.tx, frame).await
    {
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
        turn_id: Some(turn_id),
    };
    let frame = match serde_json::to_value(&params) {
        Ok(value) => notification(methods::HUB_COMMAND_PROMPT, value),
        Err(_) => {
            restore_active(state, session_id, active_before, old_turn_id.as_deref()).await;
            restore_queue_row(state, &item, session_id).await;
            return Err(ApiError::internal("failed to serialize command params"));
        }
    };
    if let Err(err) = send_command_frame(&runner.tx, &frame).await {
        // Roll back the durable queue row (original queue_id => still the head),
        // the active bookkeeping, and tell clients the prompt is queued again.
        restore_queue_row(state, &item, session_id).await;
        restore_active(state, session_id, active_before, old_turn_id.as_deref()).await;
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
            for session_id in sessions {
                if active_turn(&state, &session_id).await.is_none() {
                    dispatch_next_queued(&state, &session_id).await;
                }
            }
        }
    });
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
    let queued = match state.store.sessions_with_queued_prompts().await {
        Ok(sessions) => sessions,
        Err(err) => {
            tracing::warn!(error = %err, machine_id, "could not list the sessions with queued prompts");
            return;
        }
    };
    if queued.is_empty() {
        return;
    }
    let mine: HashSet<String> = machine_session_ids(state, machine_id)
        .await
        .into_iter()
        .collect();
    for session_id in queued {
        if mine.contains(&session_id) {
            dispatch_next_queued_locked(state, &session_id).await;
        }
    }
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
pub(crate) async fn dispatch_next_queued_locked(state: &AppState, session_id: &str) {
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
        let now = now_ms();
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
                    started_at_ms: now,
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
async fn end_turns_as(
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

/// A turn whose runner's connection went away is not ended by a timer:/// A turn whose runner's connection went away is not ended by a timer: a
/// real long turn (a workflow running for hours) can outlive any fixed
/// silence. It stays suspended until the runner comes back and reports
/// whether it still runs it ([`end_turns_the_runner_no_longer_runs`]) — or
/// until the person stops it or deletes the session. This used to cut turns
/// after [`SUSPENDED_TURN_MAX_MS`] and is deliberately gone; the state stays
/// for the hello reconciliation to consume.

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

/// Take back every prompt of the session that was handed out before the
/// runner connected (`connected_at`), not older than `since_created_at`, and
/// that no agent ever took — not counting `held`, the prompt the connection
/// this answers is holding: it is where it should be, however early it was
/// made. A person's goes back to the head of the queue and is handed out
/// again ([`take_back_untaken_prompt`]); a task's is cancelled where it
/// lies, for the task sends its prompt again by itself. What was handed back
/// is dispatched at once when a runner is there.
async fn take_back_untaken_prompts(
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
                &session_id,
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
        match take_back_untaken_prompt(state, &session_id, &message_id, local_id.as_deref(), reason)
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
        dispatch_next_queued(state, &session_id).await;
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
        clear_session_active_turns_locked(state, session_id, Some(conn_id)).await;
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
    }
    for session_id in &session_ids {
        dispatch_next_queued_locked(state, session_id).await;
    }
}

async fn machine_session_ids(state: &AppState, machine_id: &str) -> Vec<String> {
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
async fn clear_session_active_turns_locked(state: &AppState, session_id: &str, keep: Option<u64>) {
    let mut guard = state.active_turns.write().await;
    if guard
        .get(session_id)
        .is_none_or(|turn| turn.conn_id != keep)
    {
        guard.remove(session_id);
    }
    drop(guard);
    state.stale_turns.write().await.remove(session_id);
}

/// Update active-turn tracking for one event. Returns `true` when a
/// `turn.ended` cleared the active turn (caller may dispatch the next prompt).
async fn observe_turn_event(state: &AppState, session_id: &str, event: &BerryEvent) -> bool {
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
            let mut guard = state.active_turns.write().await;
            let entry = guard
                .entry(session_id.to_string())
                .or_insert_with(|| ActiveTurn {
                    turn_id: None,
                    started_at_ms: started,
                    command_id: None,
                    prompt_message_id: None,
                    started: false,
                    conn_id: None,
                });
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
        BerryEventPayload::TurnEnded { .. } => {
            let ended_turn = event
                .turn_id
                .clone()
                .or_else(|| event.source.native_turn_id.clone());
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
        if let Some(notifier) = &state.notifier {
            notifier.notify_event_detached(&event);
        }
        crate::push::event_arrived(state, &event);
    }
    crate::bots::event_arrived(state, session_id, &event);
    Ok(Some(event))
}

/// Re-insert a removed queue row at its original `queue_id` after a failed
/// dispatch/steer step.
async fn restore_queue_row(state: &AppState, item: &QueuedPromptRow, session_id: &str) {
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
async fn not_in_queue_error(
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
async fn restore_active(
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
