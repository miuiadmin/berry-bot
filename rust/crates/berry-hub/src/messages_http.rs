//! Session events, transcript, messages, read-state, delete & truncate HTTP
//! endpoints extracted from `http.rs` under Berry 2.0 monolith decomposition.

use std::collections::HashMap;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::{Json, Router};
use berry_protocol::{
    EventCursor, MarkSessionReadRequest, MessageDeleteResponse, SessionReadStateResponse,
    SetSessionReadStateRequest, TruncateMessagesRequest,
};
use berry_store::MessageRow;
use serde::Serialize;
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::http::{
    fetch_session_for_caller, initial_read_version, parse_json, parse_limit, reader_key,
    require_client, unread_content_count,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/sessions/{id}/events",
            axum::routing::get(list_events),
        )
        .route(
            "/api/v1/sessions/{id}/transcript",
            axum::routing::get(session_transcript),
        )
        .route(
            "/api/v1/sessions/{id}/messages",
            axum::routing::get(list_messages),
        )
        .route(
            "/api/v1/sessions/{id}/messages/truncate",
            axum::routing::post(truncate_session_messages),
        )
        .route(
            "/api/v1/sessions/{id}/messages/{message_id}",
            axum::routing::delete(delete_session_message),
        )
        .route(
            "/api/v1/sessions/{id}/messages/{message_id}/context",
            axum::routing::get(get_message_context),
        )
        .route(
            "/api/v1/sessions/{id}/read",
            axum::routing::post(mark_session_read),
        )
        .route(
            "/api/v1/sessions/{id}/read-state",
            axum::routing::get(get_session_read_state).put(set_session_read_state),
        )
}

// ---------------------------------------------------------------------------
// Events & messages
// ---------------------------------------------------------------------------

async fn list_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<berry_protocol::EventBatchResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let _session = fetch_session_for_caller(&state, &caller, &id).await?;
    let after =
        match query
            .get("after")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        {
            Some(raw) => Some(EventCursor::parse(raw).ok_or_else(|| {
                ApiError::bad_request("invalid_cursor", "after must be epoch:seq")
            })?),
            None => None,
        };
    let limit = parse_limit(&query, 100);
    let page = state
        .store
        .list_events(&id, after, limit)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(page.to_batch_response()))
}

/// `GET /api/v1/sessions/{id}/transcript?since=<ms>&until=<ms>&maxTools=&maxReasoning=`
///
/// The tool calls and reasoning blocks of a stretch of the session's time —
/// what its `messages` rows leave out (see [`crate::transcript`]). `since`
/// is inclusive, `until` exclusive and open-ended when absent.
async fn session_transcript(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<crate::transcript::TranscriptResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let since = query_number(&query, "since")?.unwrap_or(0);
    let until = query_number(&query, "until")?;
    let max_tools = query_number(&query, "maxTools")?.unwrap_or(150);
    let max_reasoning = query_number(&query, "maxReasoning")?.unwrap_or(100);
    let page = crate::transcript::read(
        &state.store,
        &state.stream_starts,
        &id,
        session.epoch,
        crate::transcript::TranscriptQuery {
            since,
            until,
            max_tools: max_tools.clamp(1, 2_000) as usize,
            max_reasoning: max_reasoning.clamp(1, 2_000) as usize,
        },
    )
    .await
    .map_err(ApiError::from_store)?;
    // An image a tool returned in this stretch is a file (made here when the
    // event was logged before the hub kept them), and the call names it.
    let mut page = page;
    for tool in &mut page.tools {
        crate::tool_images::keep_in_tool(&state, &session.namespace, &id, &mut tool.tool).await;
    }
    Ok(Json(page))
}

/// A whole-number query parameter; absent or blank is none. A value that
/// is not a whole number of milliseconds from the epoch is a bad request.
fn query_number(query: &HashMap<String, String>, name: &str) -> Result<Option<i64>, ApiError> {
    query
        .get(name)
        .map(|raw| raw.trim())
        .filter(|raw| !raw.is_empty())
        .map(|raw| {
            raw.parse::<i64>()
                .ok()
                .filter(|value| *value >= 0)
                .ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        format!("{name} must be a whole number of milliseconds"),
                    )
                })
        })
        .transpose()
}

/// The number the hub hands a session's next turn: past every `turn_<n>`
/// its log holds and every number handed since the hub started. A restarted
/// runner numbers a session's turns again from 1, and makes the id of a
/// turn's answer and of its thinking from that number — so without this, a
/// new turn's `msg-turn_1` was the id of an answer long settled, and the
/// hub's `messages` row of the old answer was written over with the new one.
pub(crate) async fn next_turn_number(state: &AppState, session_id: &str) -> u64 {
    let mut numbers = state.turn_numbers.lock().await;
    let seeded = match numbers.get(session_id) {
        Some(number) => *number,
        None => {
            // Stored by the previous hub process when it handed out a turn;
            // only a session that has never had one stored reads its log.
            let stored = state
                .store
                .get_turn_counter(session_id)
                .await
                .unwrap_or(None);
            let number = match stored {
                Some(number) => number.max(0) as u64,
                None => {
                    let number = state.store.max_turn_number(session_id).await.unwrap_or(0);
                    if let Err(err) = state
                        .store
                        .set_turn_counter(session_id, number as i64)
                        .await
                    {
                        tracing::warn!(error = %err, session_id, "could not store the turn counter");
                    }
                    number
                }
            };
            if numbers.len() >= 4096 {
                numbers.clear();
            }
            numbers.insert(session_id.to_string(), number);
            number
        }
    };
    let next = seeded + 1;
    if let Err(err) = state.store.set_turn_counter(session_id, next as i64).await {
        tracing::warn!(error = %err, session_id, "could not store the turn counter");
    }
    if numbers.len() >= 4096 {
        numbers.clear();
    }
    numbers.insert(session_id.to_string(), next);
    next
}

/// The next turn's number and its hub-assigned identity (`turn_<n>`). One
/// source of identity for the prompt, runner turn, answer/thinking ids and
/// event ids.
pub(crate) async fn next_turn_identity(state: &AppState, session_id: &str) -> (u64, String) {
    let number = next_turn_number(state, session_id).await;
    (number, format!("turn_{number}"))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageDto {
    id: String,
    session_id: String,
    seq: i64,
    local_id: Option<String>,
    role: Option<String>,
    content: Value,
    created_at: i64,
    invoked_at: Option<i64>,
    delivery_state: String,
}

impl From<MessageRow> for MessageDto {
    fn from(row: MessageRow) -> Self {
        Self {
            id: row.id,
            session_id: row.session_id,
            seq: row.seq,
            local_id: row.local_id,
            role: row.role,
            content: row.content,
            created_at: row.created_at,
            invoked_at: row.invoked_at,
            delivery_state: row.delivery_state,
        }
    }
}

#[derive(Debug, Serialize)]
struct MessageListResponse {
    messages: Vec<MessageDto>,
}

/// `GET /api/v1/sessions/{id}/messages?limit=&before=&after=` (also accepts
/// `afterSeq` as the forward cursor for bridge catch-up).
///
/// - `before=<seq>` returns the newest `limit` messages with `seq < before`
///   (ascending), i.e. the page immediately above the cursor.
/// - `after=<seq>` / `afterSeq=<seq>` alone returns the earliest `limit`
///   messages with `seq > after` (ascending) for forward catch-up; combined
///   with `before` it returns the newest `limit` messages inside the open
///   range.
/// - neither returns the newest `limit` messages (tail window).
///
/// Message `seq` is one per-session monotonically increasing sequence assigned
/// at projection time (`insert_message_next_seq`), so backward and forward
/// walks over it visit every projected row exactly once.
///
/// With `order=position` the page is ordered by the legacy timeline position
/// `(createdAt, seq)` instead, with `beforeAt`/`afterAt` (and optional
/// `untilAt`+`until`, inclusive) naming the position cursor; `before`/`after`
/// carry the seq part of that cursor. The old Web's message window pages by
/// that position, which can differ from insertion (seq) order for queued
/// prompts.
async fn list_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<MessageListResponse>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let _existing = fetch_session_for_caller(&state, &caller, &id).await?;
    let limit = parse_limit(&query, 50);
    let before = parse_opt_i64_query(&query, "before", "invalid_before")?;
    let after = parse_opt_i64_query(&query, "after", "invalid_after")?.or(parse_opt_i64_query(
        &query,
        "afterSeq",
        "invalid_after",
    )?);
    let by_position = query
        .get("order")
        .map(|value| value.trim() == "position")
        .unwrap_or(false);
    let before_pos = if by_position {
        parse_opt_i64_query(&query, "beforeAt", "invalid_before")?
            .map(|at| (at, before.unwrap_or(i64::MAX)))
    } else {
        None
    };
    let after_pos = if by_position {
        parse_opt_i64_query(&query, "afterAt", "invalid_after")?.map(|at| (at, after.unwrap_or(0)))
    } else {
        None
    };
    let until_pos = if by_position {
        parse_opt_i64_query(&query, "untilAt", "invalid_until")?.map(|at| {
            (
                at,
                parse_opt_i64_query(&query, "until", "invalid_until")
                    .ok()
                    .flatten()
                    .unwrap_or(i64::MAX),
            )
        })
    } else {
        None
    };
    let store = state.store.clone();
    let id_for_task = id.clone();
    let rows = crate::db_exec::run_cancel_safe_guarded(
        crate::db_exec::heavy_read_semaphore(),
        std::time::Duration::from_secs(6),
        async move {
            if by_position {
                store
                    .list_messages_by_position(
                        &id_for_task,
                        limit,
                        before_pos,
                        after_pos,
                        until_pos,
                    )
                    .await
                    .map_err(ApiError::from_store)
            } else {
                store
                    .list_messages_window(&id_for_task, limit, before, after)
                    .await
                    .map_err(ApiError::from_store)
            }
        },
    )
    .await?;
    Ok(Json(MessageListResponse {
        messages: rows.into_iter().map(MessageDto::from).collect(),
    }))
}

fn parse_opt_i64_query(
    query: &HashMap<String, String>,
    key: &str,
    code: &'static str,
) -> Result<Option<i64>, ApiError> {
    let Some(raw) = query.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    raw.parse::<i64>()
        .map(Some)
        .map_err(|_| ApiError::bad_request(code, format!("{key} must be an integer")))
}

/// `POST /api/v1/sessions/{id}/read` body `{lastReadSeq?}` -> 200
/// `SessionReadStateResponse{lastReadSeq, lastReadAt?, unreadCount}` (B-09).
///
/// The read cursor is the session's **content revision** (`transcript_seq`,
/// the newest event that changed the visible conversation): `lastReadSeq`
/// defaults to it, must satisfy `0 <= lastReadSeq <= lastSeq`
/// (400 `invalid_request`), and values above `transcriptSeq` (a journal seq
/// past the content head, as older clients sent) clamp down to it — a cursor
/// can never stand ahead of content that has not been written yet. Read state
/// is per-caller (`user:<id>` / `admin`).
async fn mark_session_read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<MarkSessionReadRequest>, JsonRejection>,
) -> Result<Json<SessionReadStateResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let last_read_seq = match req.last_read_seq {
        Some(seq) => {
            if seq < 0 || seq > session.last_seq {
                return Err(ApiError::bad_request(
                    "invalid_request",
                    format!(
                        "lastReadSeq must be between 0 and session lastSeq {}",
                        session.last_seq
                    ),
                ));
            }
            seq.min(session.transcript_seq)
        }
        None => session.transcript_seq,
    };
    let (reader, user_id) = reader_key(&caller);
    let row = state
        .store
        .set_read_state_with_epoch(
            &id,
            &session.namespace,
            &reader,
            user_id.as_deref(),
            last_read_seq,
            session.epoch,
        )
        .await
        .map_err(ApiError::from_store)?;
    crate::list_changes::note(&state, &session.namespace, &id, "read").await;
    let unread = unread_content_count(
        &state,
        &id,
        session.epoch,
        session.transcript_seq,
        row.last_read_seq,
    )
    .await;
    Ok(Json(SessionReadStateResponse {
        last_read_seq: row.last_read_seq,
        last_read_at: Some(row.last_read_at),
        unread_count: unread,
        manual_unread: row.manual_unread,
        version: row.version,
    }))
}

/// `GET /api/v1/sessions/{id}/read-state` -> 200 `SessionReadStateResponse`
/// for the calling identity (B-09); no stored record reads as
/// `lastReadSeq: 0`, `lastReadAt: null`, `unreadCount: lastSeq`.
async fn get_session_read_state(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<SessionReadStateResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let (reader, _) = reader_key(&caller);
    let row = state
        .store
        .get_read_state(&id, &reader)
        .await
        .map_err(ApiError::from_store)?;
    let last_read_seq = row.as_ref().map(|r| r.last_read_seq).unwrap_or(0);
    let unread = unread_content_count(
        &state,
        &id,
        session.epoch,
        session.transcript_seq,
        last_read_seq,
    )
    .await;
    Ok(Json(SessionReadStateResponse {
        last_read_seq,
        last_read_at: row.as_ref().map(|r| r.last_read_at),
        unread_count: unread,
        manual_unread: row.as_ref().is_some_and(|r| r.manual_unread),
        version: row
            .as_ref()
            .map(|r| r.version)
            .unwrap_or_else(|| initial_read_version(session.epoch)),
    }))
}

/// `PUT /api/v1/sessions/{id}/read-state` body
/// `{type: "read"|"unread", readRevision?, expectedVersion?}` -> 200
/// `SessionReadStateResponse`. This is the old Web's read-state write:
/// - "unread" sets a manual flag without moving the watermark. It is a
///   compare-and-set: `expectedVersion` (when given) must match the current
///   version or the answer is 409 `read_state_conflict` with the authoritative
///   `readState` in the error details (top level too) so clients can merge.
/// - "read" is a monotonic acknowledgement and NEVER conflicts: the watermark
///   advances to the maximum, and a manual unread flag is cleared only when
///   `expectedVersion` names the version the caller observed. A stale
///   automatic read therefore cannot erase a newer manual choice, and still
///   advances what it has seen instead of being rejected. The cursor is a
///   **content revision** (`transcriptSeq`): `readRevision` (default: the
///   content head) must be `<= lastSeq` and clamps to `transcriptSeq` — a
///   journal seq past the content head never stands ahead of future content.
async fn set_session_read_state(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<SetSessionReadStateRequest>, JsonRejection>,
) -> Result<Json<SessionReadStateResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let kind = req.kind.trim().to_ascii_lowercase();
    if kind != "read" && kind != "unread" {
        return Err(ApiError::bad_request(
            "invalid_request",
            "type must be read or unread",
        ));
    }
    let (reader, user_id) = reader_key(&caller);
    let row = if kind == "unread" {
        let current = state
            .store
            .get_read_state(&id, &reader)
            .await
            .map_err(ApiError::from_store)?;
        let current_version = current
            .as_ref()
            .map(|r| r.version)
            .unwrap_or_else(|| initial_read_version(session.epoch));
        if let Some(expected) = req.expected_version
            && expected != current_version
        {
            let last_read = current.as_ref().map(|r| r.last_read_seq).unwrap_or(0);
            let manual = current.as_ref().is_some_and(|r| r.manual_unread);
            return Err(ApiError::conflict(
                "read_state_conflict",
                format!("read state version is {current_version}, expected {expected}"),
            )
            .with_details(json!({
                "readState": {
                    "readRevision": last_read,
                    "manualUnread": manual,
                    "version": current_version,
                }
            })));
        }
        state
            .store
            .set_manual_unread(
                &id,
                &session.namespace,
                &reader,
                user_id.as_deref(),
                true,
                session.epoch,
            )
            .await
            .map_err(ApiError::from_store)?
    } else {
        // The read cursor lives in content-revision space (`transcript_seq`),
        // the same number unread is computed against. A journal seq between
        // the content head and `lastSeq` (older clients sent the page's
        // `lastSeq`) is accepted and clamped to the content head; one past
        // `lastSeq` is invalid.
        let last_read_seq = match req.read_revision {
            Some(seq) => {
                if seq < 0 || seq > session.last_seq {
                    return Err(ApiError::bad_request(
                        "invalid_request",
                        format!(
                            "readRevision must be between 0 and session lastSeq {}",
                            session.last_seq
                        ),
                    ));
                }
                seq.min(session.transcript_seq)
            }
            None => session.transcript_seq,
        };
        state
            .store
            .ack_read_state(
                &id,
                &session.namespace,
                &reader,
                user_id.as_deref(),
                last_read_seq,
                req.expected_version,
                session.epoch,
            )
            .await
            .map_err(ApiError::from_store)?
    };
    crate::list_changes::note(&state, &session.namespace, &id, "read").await;
    let unread = unread_content_count(
        &state,
        &id,
        session.epoch,
        session.transcript_seq,
        row.last_read_seq,
    )
    .await;
    Ok(Json(SessionReadStateResponse {
        last_read_seq: row.last_read_seq,
        last_read_at: Some(row.last_read_at),
        unread_count: unread,
        manual_unread: row.manual_unread,
        version: row.version,
    }))
}

/// `DELETE /api/v1/sessions/{id}/messages/{messageId}` -> 200
/// `MessageDeleteResponse` (B-04).
///
/// Removes the message from the `messages` / `message_search` projection and
/// its closure (same `seq` / same `localId` rows, matching queued prompt),
/// recording tombstones in `deleted_messages`. Unknown message -> 404
/// `message_not_found`. The append-only event log is not rewritten.
async fn delete_session_message(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, message_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<MessageDeleteResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    fetch_session_for_caller(&state, &caller, &id).await?;
    let expected = crate::session_fence::FenceExpectation::from_query(&query)?;
    // Unified write fence (`2.1-W2-03` / `RC-M2`): gate + optimistic
    // expectation, refuse while a turn is active, then settle side state.
    let (fence, session) = crate::session_fence::SessionFence::enter(&state, &id, expected).await?;
    crate::session_fence::SessionFence::require_idle(&state, &id).await?;
    let outcome = state
        .store
        .delete_message(&id, &message_id)
        .await
        .map_err(ApiError::from_store)?;
    // Whenever projected messages are deleted, clear the native session id,
    // checkpoints, pending resume prompts and active task schedules, and
    // refresh `seedHistory` so the next turn's resume never resurrects deleted
    // messages from native CLI transcripts.
    if outcome.deleted_count > 0 {
        crate::session_fence::settle_history(&state, &id).await?;
        crate::session_ops::seed_history(&state, &id).await?;
    } else if session
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get(crate::session_ops::SEED_HISTORY_KEY))
        .is_some()
    {
        crate::session_ops::seed_history(&state, &id).await?;
    }
    drop(fence);
    if outcome.deleted_count > 0 {
        crate::session_ops::drop_runner_session(&state, &session).await;
    }
    Ok(Json(MessageDeleteResponse {
        deleted_message_ids: outcome.deleted_message_ids,
        deleted_count: outcome.deleted_count,
        expanded_reason: outcome.expanded_reason,
    }))
}

/// `GET /api/v1/sessions/{id}/messages/{message_id}/context?before=&after=`
/// (`WB-P16`): exact seq-cursor window around `message_id` without scanning a
/// fixed 500-row tail.
async fn get_message_context(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, message_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let _session = fetch_session_for_caller(&state, &caller, &id).await?;
    let Some(target) = state
        .store
        .get_message(&id, &message_id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Err(ApiError::not_found(
            "message_not_found",
            "message not found",
        ));
    };
    let before = query
        .get("before")
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(25)
        .clamp(0, 200);
    let after = query
        .get("after")
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(25)
        .clamp(0, 200);
    let before_rows = if before > 0 {
        state
            .store
            .list_messages_window(&id, before, Some(target.seq), None)
            .await
            .map_err(ApiError::from_store)?
    } else {
        Vec::new()
    };
    let after_rows = if after > 0 {
        state
            .store
            .list_messages_window(&id, after, None, Some(target.seq))
            .await
            .map_err(ApiError::from_store)?
    } else {
        Vec::new()
    };
    let mut messages = Vec::with_capacity(before_rows.len() + 1 + after_rows.len());
    messages.extend(before_rows.into_iter().map(MessageDto::from));
    let target_index = messages.len();
    let target_seq = target.seq;
    messages.push(MessageDto::from(target));
    messages.extend(after_rows.into_iter().map(MessageDto::from));
    let first_seq = messages.first().map(|m| m.seq);
    let last_seq = messages.last().map(|m| m.seq);
    Ok(Json(serde_json::json!({
        "sessionId": id,
        "targetMessageId": message_id,
        "targetSeq": target_seq,
        "targetIndex": target_index,
        "beforeSeq": first_seq,
        "afterSeq": last_seq,
        "messages": messages,
    })))
}

/// `POST /api/v1/sessions/{id}/messages/truncate` body `{fromSeq}` -> 200
/// `MessageDeleteResponse` (B-04): deletes all projected messages with
/// `seq >= fromSeq` (`fromSeq < 0` -> 400 `invalid_request`).
async fn truncate_session_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<TruncateMessagesRequest>, JsonRejection>,
) -> Result<Json<MessageDeleteResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    fetch_session_for_caller(&state, &caller, &id).await?;
    if req.from_seq < 0 {
        return Err(ApiError::bad_request(
            "invalid_request",
            "fromSeq must be >= 0",
        ));
    }
    let expected = crate::session_fence::FenceExpectation::from_parts(
        req.expected_epoch,
        req.expected_last_seq,
    )?;
    let (fence, session) = crate::session_fence::SessionFence::enter(&state, &id, expected).await?;
    crate::session_fence::SessionFence::require_idle(&state, &id).await?;
    let outcome = state
        .store
        .truncate_messages(&id, req.from_seq)
        .await
        .map_err(ApiError::from_store)?;
    if outcome.deleted_count > 0 {
        crate::session_fence::settle_history(&state, &id).await?;
        crate::session_ops::seed_history(&state, &id).await?;
    } else if session
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get(crate::session_ops::SEED_HISTORY_KEY))
        .is_some()
    {
        crate::session_ops::seed_history(&state, &id).await?;
    }
    drop(fence);
    if outcome.deleted_count > 0 {
        crate::session_ops::drop_runner_session(&state, &session).await;
    }
    Ok(Json(MessageDeleteResponse {
        deleted_message_ids: outcome.deleted_message_ids,
        deleted_count: outcome.deleted_count,
        expanded_reason: outcome.expanded_reason,
    }))
}
