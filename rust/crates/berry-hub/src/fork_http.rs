//! Session fork & rewind HTTP endpoints (`fork`, `rewind`) extracted from
//! `http.rs` under Berry 2.0 Wave 2/3 monolith decomposition.

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::{Json, Router};
use berry_protocol::{
    ForkSessionRequest, ForkSessionResponse, RewindSessionRequest, RewindSessionResponse,
};
use berry_store::SessionRow;

use crate::error::ApiError;
use crate::http::{
    decorate_session_dto_for_caller, fetch_session_for_caller, parse_json, require_client,
    validate_client_session_id,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/sessions/{id}/fork",
            axum::routing::post(fork_session),
        )
        .route(
            "/api/v1/sessions/{id}/rewind",
            axum::routing::post(rewind_session),
        )
        .route(
            "/api/v1/sessions/{id}/worktree",
            axum::routing::post(session_create_worktree),
        )
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionWorktreeRequest {
    #[serde(default)]
    name: Option<String>,
}

/// `POST /api/v1/sessions/{id}/worktree` body `{name?}` ->
/// `{worktreePath, branch, basePath}` (Berry 2.1 `RC-M7`): creates a sibling
/// Git worktree from `HEAD` of the session's current `cwd` on its machine and
/// moves the session's `cwd` + `metadata.worktree` onto the new worktree.
async fn session_create_worktree(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<SessionWorktreeRequest>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = body
        .map(|Json(r)| r)
        .unwrap_or(SessionWorktreeRequest { name: None });
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let cwd = session
        .cwd
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::bad_request("invalid_request", "session has no cwd"))?;
    let (_, handle) = crate::http::runner_for_session(&state, &session).await?;
    let answer = crate::state::runner_request(
        &state,
        &handle,
        berry_protocol::methods::HUB_LOCAL,
        serde_json::json!({
            "op": "gitWorktreeCreate",
            "cwd": cwd,
            "query": req.name.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        }),
        std::time::Duration::from_secs(20),
    )
    .await
    .map_err(|err| {
        ApiError::new(
            axum::http::StatusCode::BAD_GATEWAY,
            "worktree_failed",
            format!("worktree creation failed: {}", err.message),
        )
    })?;
    let worktree_path = answer
        .get("path")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| ApiError::internal("runner returned no worktree path"))?;
    let branch = answer
        .get("git")
        .and_then(|g| g.get("branch"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let base_path = answer
        .get("git")
        .and_then(|g| g.get("output"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or(cwd);
    let worktree_meta = serde_json::json!({
        "basePath": base_path,
        "branch": branch,
        "name": req.name.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(branch),
        "worktreePath": worktree_path,
        "createdAt": crate::state::now_ms(),
    });
    state
        .store
        .set_session_worktree(&id, worktree_path, &worktree_meta)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(serde_json::json!({
        "worktreePath": worktree_path,
        "branch": branch,
        "basePath": base_path,
    })))
}

// ---------------------------------------------------------------------------
// Fork & rewind (M3 B5)
// ---------------------------------------------------------------------------

/// `POST /api/v1/sessions/{id}/fork` -> 200 `{session: SessionDto}`.
///
/// Client auth + `fetch_session_for_caller` (missing or other-namespace
/// source -> 404 `session_not_found`). The forked session inherits the
/// source's namespace and fields and is fully independent afterwards (own id,
/// event log, message projection + search index). An `uptoSeq` outside
/// `0..=lastSeq` -> 400 `invalid_request`; an existing `newId` -> 409
/// `conflict`. No event is appended or broadcast for the fork itself.
async fn fork_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<ForkSessionRequest>, JsonRejection>,
) -> Result<Json<ForkSessionResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    if let Some(new_id) = req.new_id.as_deref() {
        validate_client_session_id("newId", new_id)?;
    }
    fetch_session_for_caller(&state, &caller, &id).await?;
    let expected = crate::session_fence::FenceExpectation::from_parts(
        req.expected_epoch,
        req.expected_last_seq,
    )?;
    // M-10: refuse forks that would copy more than `fork_max_events` events
    // (`0` = unlimited) before any copy is written.
    let max_events = state.config.fork_max_events;
    let max_events = if max_events == 0 {
        None
    } else {
        Some(max_events.min(usize::MAX as u64) as usize)
    };
    // Unified write fence: the source snapshot is read under `queue_gate`
    // with the optimistic `(expectedEpoch, expectedLastSeq)` check, so a
    // concurrent prompt/rewind/delete cannot race the fork boundary.
    let (fence, _source) = crate::session_fence::SessionFence::enter(&state, &id, expected).await?;
    // A fork at a message (B1): what came before it — the message itself and
    // all after it stay with the source.
    let row = match req.before_message_id.as_deref().map(str::trim) {
        Some(message_id) if !message_id.is_empty() => {
            let (to_seq, cut) = message_cut(&state, &_source, message_id).await?;
            state
                .store
                .fork_session_at_message(
                    &id,
                    req.new_id,
                    to_seq,
                    cut.from_seq,
                    req.tag.as_deref(),
                    max_events,
                )
                .await
                .map_err(ApiError::from_store)?
        }
        _ => state
            .store
            .fork_session_with_limit(
                &id,
                req.new_id,
                req.upto_seq,
                req.tag.as_deref(),
                max_events,
            )
            .await
            .map_err(ApiError::from_store)?,
    };
    // The fork begins a native session of its own: the agent is told the
    // conversation the fork kept with its first prompt.
    crate::session_ops::seed_history(&state, &row.id).await?;
    drop(fence);
    crate::list_changes::note(&state, &row.namespace, &row.id, "session").await;
    let fresh = fetch_session_for_caller(&state, &caller, &row.id).await?;
    let mut session = crate::session_view::session_dto(&fresh, false);
    crate::sessions_http::fill_status_summary(&state, &fresh, &mut session).await;
    Ok(Json(ForkSessionResponse { session }))
}

/// `POST /api/v1/sessions/{id}/rewind` -> 200 `{session: SessionDto}`.
///
/// Client auth + `fetch_session_for_caller`. Refused with 409 `turn_active`
/// while the session has an active turn in hub memory (checked under
/// `queue_gate` so it cannot race a prompt dispatch). The session advances to
/// `epoch + 1`, which holds the events up to `toSeq` again as history, so
/// `lastSeq` becomes `toSeq` (old epoch rows stay for audit); a `toSeq`
/// outside `0..=lastSeq` -> 400 `invalid_request`. Back to a message
/// (`beforeMessageId`) instead: the rows from that message on are deleted and
/// the events kept are those before its turn. A raw `toSeq` rewind cuts the
/// projected messages to those created no later than its last kept event (all
/// of them when `toSeq` is 0). Either way the agent's own session id is
/// forgotten, so the next prompt begins a native session of its own that is
/// told the kept conversation. On success every live subscriber of the session
/// receives `hub.snapshot-required` with reason `epoch_changed`.
async fn rewind_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<RewindSessionRequest>, JsonRejection>,
) -> Result<Json<RewindSessionResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    fetch_session_for_caller(&state, &caller, &id).await?;
    let expected = crate::session_fence::FenceExpectation::from_parts(
        req.expected_epoch,
        req.expected_last_seq,
    )?;
    // Unified write fence (`2.1-W2-03` / `RC-M2`): one gate + optimistic
    // expectation, then stop/refuse active work, mutate, and settle the
    // derived state (checkpoints, resume prompts, native id, tasks, seed).
    let (fence, session) = crate::session_fence::SessionFence::enter(&state, &id, expected).await?;
    // Back to a message (B1): it and everything after it leave the
    // conversation; the log keeps the events before its turn.
    let cut = match req.before_message_id.as_deref().map(str::trim) {
        Some(message_id) if !message_id.is_empty() => {
            Some(message_cut(&state, &session, message_id).await?)
        }
        _ => None,
    };
    // A request that says neither where to go back to nor the message it goes
    // back to takes nothing back.
    let to_seq = match (&cut, req.to_seq) {
        (Some((to_seq, _)), _) => *to_seq,
        (None, Some(to_seq)) => to_seq,
        (None, None) => {
            return Err(ApiError::bad_request(
                "invalid_request",
                "toSeq or beforeMessageId is required",
            ));
        }
    };
    crate::session_fence::SessionFence::require_idle(&state, &id).await?;
    let row = state
        .store
        .rewind_session(&id, to_seq)
        .await
        .map_err(ApiError::from_store)?;
    match &cut {
        Some((_, cut)) => {
            state
                .store
                .truncate_messages(&id, cut.from_seq)
                .await
                .map_err(ApiError::from_store)?;
        }
        None => {
            // Raw toSeq: keep the projected messages the kept events
            // cover — created no later than the last of them (none when
            // the log was emptied). The old epoch's rows stay for audit,
            // so the cutoff is read from the epoch just left behind.
            let old_epoch = row.epoch.saturating_sub(1);
            match state
                .store
                .event_timestamp_upto(&id, old_epoch, to_seq)
                .await
                .map_err(ApiError::from_store)?
            {
                Some(cutoff) => {
                    state
                        .store
                        .truncate_messages_after(&id, cutoff)
                        .await
                        .map_err(ApiError::from_store)?;
                }
                None => {
                    state
                        .store
                        .truncate_messages(&id, 0)
                        .await
                        .map_err(ApiError::from_store)?;
                }
            }
        }
    }
    // The agent's own session knows the part that was taken back: the next
    // prompt begins a native session of its own, and the runner drops what
    // it cached. What was kept is told to the agent with that next prompt.
    crate::session_fence::settle_history(&state, &id).await?;
    crate::session_ops::seed_history(&state, &id).await?;
    drop(fence);
    crate::session_ops::drop_runner_session(&state, &session).await;
    crate::state::broadcast_snapshot_required(&state, &id, "epoch_changed").await;
    crate::list_changes::note(&state, &session.namespace, &id, "session").await;
    let fresh = fetch_session_for_caller(&state, &caller, &id).await?;
    Ok(Json(RewindSessionResponse {
        session: decorate_session_dto_for_caller(&state, &caller, &fresh).await?,
    }))
}

/// Where a message cuts a conversation, as the log says too: the rows from
/// the message's own seq on leave ([`berry_store::MessageCut`]), and the
/// events from the first of its turn's on — so `to_seq`, the last event kept,
/// is one less than the turn's first. The events before a turn are found the
/// way the store does ([`Store::prompt_turn_first_seq`]); a message that
/// began no turn leaves the log as it is.
async fn message_cut(
    state: &AppState,
    session: &SessionRow,
    message_id: &str,
) -> Result<(i64, berry_store::MessageCut), ApiError> {
    let cut = state
        .store
        .cut_before_message(&session.id, message_id)
        .await
        .map_err(ApiError::from_store)?;
    let to_seq = match &cut.prompt {
        Some(prompt) => {
            state
                .store
                .prompt_turn_first_seq(&session.id, session.epoch, prompt)
                .await
                .map_err(ApiError::from_store)?
                - 1
        }
        // An answer with no prompt before it: everything the log holds is its turn's.
        None => 0,
    };
    Ok((to_seq.max(0), cut))
}
