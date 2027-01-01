//! Session CRUD & projection decoration HTTP endpoints (`POST/GET /api/v1/sessions`,
//! `GET/PATCH/DELETE /api/v1/sessions/{id}`) extracted from `http.rs` under Berry 2.0
//! monolith decomposition — graduating `http.rs` below the 1,500-line default ceiling.

use std::collections::HashMap;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use berry_protocol::{
    BerryEventPayload, Channel, CreateSessionRequest, CreateSessionResponse, PatchSessionRequest,
    SessionDto, SessionListResponse,
};
use berry_store::{
    NewSession, SessionArchiveFilter, SessionListFilter, SessionReadStateRow, SessionRow,
};
use serde_json::{Value, json};

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::{
    dispatch_cancel, effective_namespace, parse_json, parse_limit, require_client,
    validate_client_session_id,
};
use crate::mode_goal_http::{append_and_broadcast_event, hub_event};
use crate::state::{AppState, now_ms};

const ALLOWED_SESSION_STATUSES: &[&str] =
    &["active", "archived", "completed", "failed", "cancelled"];

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/sessions",
            axum::routing::post(create_session).get(list_sessions),
        )
        .route(
            "/api/v1/sessions/{id}",
            axum::routing::get(get_session)
                .patch(patch_session)
                .delete(delete_session),
        )
        .route(
            "/api/v1/sessions/{id}/title-suggestion",
            axum::routing::post(suggest_session_title),
        )
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async fn create_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<CreateSessionRequest>, JsonRejection>,
) -> Result<Json<CreateSessionResponse>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let req = parse_json(body)?;
    // Users are pinned to their own namespace; an explicit different
    // namespace in the body is rejected (403 namespace_forbidden). Admins keep
    // the M1 behaviour (body namespace or "default").
    let namespace = match &caller {
        Caller::Admin => req
            .namespace
            .clone()
            .unwrap_or_else(|| "default".to_string()),
        Caller::User { namespace, .. } => {
            if let Some(requested) = req
                .namespace
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && requested != namespace
            {
                return Err(ApiError::forbidden(
                    "namespace_forbidden",
                    format!("cannot create a session in namespace {requested}"),
                ));
            }
            namespace.clone()
        }
    };
    if let Some(session_id) = req.session_id.as_deref() {
        validate_client_session_id("sessionId", session_id)?;
    }
    // A session referencing an existing machine from another namespace is
    // rejected; unknown machines are allowed (they may register later).
    if let Some(machine_id) = req.machine_id.as_deref()
        && let Some(machine) = state
            .store
            .get_machine(machine_id)
            .await
            .map_err(ApiError::from_store)?
        && machine.namespace != namespace
    {
        return Err(ApiError::forbidden(
            "machine_namespace_mismatch",
            format!("machine {machine_id} belongs to another namespace"),
        ));
    }
    // A `worktree` workspace (Berry 2.1 `RC-M7`): ask the machine's runner to
    // create a sibling Git worktree beside `cwd`'s repository, then store its
    // path as the session's `cwd` and the typed info under `metadata.worktree`.
    // Get-or-create on an existing id does not provision a second worktree.
    let mut cwd = req.cwd.clone();
    let mut metadata = req.metadata.clone();
    if let Some(berry_protocol::SessionWorkspace::Worktree { name_hint }) = req.workspace.as_ref() {
        let already_exists = match req.session_id.as_deref() {
            Some(id) => state
                .store
                .get_session(id)
                .await
                .map_err(ApiError::from_store)?
                .is_some(),
            None => false,
        };
        if !already_exists {
            let repo_dir = cwd
                .as_deref()
                .map(str::trim)
                .filter(|dir| !dir.is_empty())
                .ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        "cwd must name the repository directory for a worktree workspace",
                    )
                })?;
            if let Some(meta) = &metadata
                && !meta.is_object()
            {
                return Err(ApiError::bad_request(
                    "invalid_metadata",
                    "metadata must be an object",
                ));
            }
            let machine_id = req
                .machine_id
                .as_deref()
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        "machineId is required for a worktree workspace",
                    )
                })?;
            let handle = crate::machine_local::machine_runner(&state, &caller, machine_id).await?;
            let worktree = crate::machine_local::create_worktree_on_machine(
                &state,
                &handle,
                repo_dir,
                name_hint.as_deref(),
            )
            .await?;
            cwd = Some(worktree.worktree_path.clone());
            let mut meta = metadata.take().unwrap_or_else(|| json!({}));
            if let Some(object) = meta.as_object_mut() {
                object.insert(
                    "worktree".to_string(),
                    serde_json::to_value(&worktree)
                        .map_err(|_| ApiError::internal("failed to serialize the worktree"))?,
                );
            }
            metadata = Some(meta);
        }
    }
    let new = NewSession {
        id: req.session_id,
        namespace: Some(namespace),
        machine_id: req.machine_id,
        tag: req.tag,
        agent: req.agent,
        model: req.model,
        cwd,
        metadata,
    };
    let row = state
        .store
        .create_session(new)
        .await
        .map_err(ApiError::from_store)?;
    // get-or-create on an existing id: never hand a user another namespace's
    // session row.
    if !caller.can_access_session(&row) {
        return Err(ApiError::not_found(
            "session_not_found",
            format!("session {} not found", row.id),
        ));
    }
    // G-15 activity: record the session create/attach observation (best effort).
    let summary = row
        .tag
        .clone()
        .or_else(|| row.title.clone())
        .or_else(|| row.agent.clone());
    crate::activity::record_observation(
        &state,
        &row.namespace,
        Some(&row.id),
        row.machine_id.as_deref(),
        "session.created",
        summary.as_deref(),
        Some(json!({
            "machineId": row.machine_id,
            "agent": row.agent,
            "model": row.model,
        })),
    )
    .await;
    crate::list_changes::note(&state, &row.namespace, &row.id, "session").await;
    let mut dto = crate::session_view::session_dto(&row, false);
    fill_status_summary(&state, &row, &mut dto).await;
    Ok(Json(CreateSessionResponse { session: dto }))
}

async fn list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<axum::response::Response, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let requested = query
        .get("namespace")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let namespace = effective_namespace(&caller, requested);
    let limit = parse_limit(&query, 50);
    let archive_filter = parse_archive_filter(&query)?;
    let pinned_filter = parse_pinned_filter(&query)?;
    let rows = state
        .store
        .list_sessions_filtered(
            namespace.as_deref(),
            limit,
            SessionListFilter {
                archived: archive_filter,
                pinned: pinned_filter,
            },
        )
        .await
        .map_err(ApiError::from_store)?;
    let (reader, _) = reader_key(&caller);
    let read_states = state
        .store
        .read_state_rows_for_reader(&reader)
        .await
        .map_err(ApiError::from_store)?;
    // One look at the connected runners serves the whole list.
    let runners = crate::availability::MachineDirectory::snapshot(&state).await;
    let task_summaries = state
        .store
        .session_task_summaries()
        .await
        .unwrap_or_default();
    let active_turns = state.active_turns.read().await.clone();
    let status_ids: Vec<String> = rows.iter().map(|row| row.id.clone()).collect();
    let status_summaries = state
        .store
        .session_status_summaries(&status_ids)
        .await
        .unwrap_or_default();
    // Batched unread computation on `read_pool` (eliminates O(N) write-pool storm).
    let unread_queries: Vec<(String, i64, i64)> = rows
        .iter()
        .filter_map(|row| {
            let last_read = read_states
                .get(&row.id)
                .map(|r| r.last_read_seq)
                .unwrap_or(0);
            (row.transcript_seq > last_read).then(|| (row.id.clone(), row.epoch, last_read))
        })
        .collect();
    let unread_map = if unread_queries.is_empty() {
        std::collections::HashMap::new()
    } else {
        let store = state.store.clone();
        crate::db_exec::run_cancel_safe_guarded(
            crate::db_exec::heavy_read_semaphore(),
            std::time::Duration::from_secs(6),
            async move {
                store
                    .count_content_events_after_batch(&unread_queries)
                    .await
                    .map_err(ApiError::from_store)
            },
        )
        .await
        .unwrap_or_default()
    };
    let mut sessions = Vec::with_capacity(rows.len());
    for row in &rows {
        // A row of the list leaves out what only the session's page reads.
        let mut dto = crate::session_view::session_dto(row, true);
        let read = read_states.get(&row.id);
        let unread = unread_map.get(&row.id).copied().unwrap_or(0);
        apply_read_fields(&mut dto, row.epoch, read, unread);
        apply_active_turn(&mut dto, active_turns.get(&row.id));
        dto.status_summary = status_summaries.get(&row.id).cloned();
        runners.decorate(&mut dto, row);
        if let Some(summary) = task_summaries.iter().find(|s| s.session_id == row.id) {
            dto.active_task_count = Some(summary.active_count);
            dto.next_task_run_at = summary.next_run_at;
        }
        sessions.push(dto);
    }
    // Conditional read: the old Web polls the list and sends the ETag back as
    // `If-None-Match`; an unchanged list answers 304 instead of re-sending
    // hundreds of rows.
    let body = serde_json::to_vec(&SessionListResponse {
        sessions,
        next_cursor: None,
    })
    .map_err(|err| ApiError::internal(format!("failed to serialize sessions: {err}")))?;
    let etag = format!("\"{}\"", crate::blobs::sha256_hex(&body));
    if let Some(if_none_match) = headers.get("if-none-match").and_then(|v| v.to_str().ok())
        && etag_matches(if_none_match, &etag)
    {
        return axum::response::Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header("etag", etag)
            .body(axum::body::Body::empty())
            .map_err(|_| ApiError::internal("failed to build 304 response"));
    }
    axum::response::Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .header("etag", etag)
        .body(axum::body::Body::from(body))
        .map_err(|_| ApiError::internal("failed to build sessions response"))
}

/// Whether an `If-None-Match` header names `etag` (weak validators compare
/// equal; `*` matches anything).
fn etag_matches(header: &str, etag: &str) -> bool {
    header.split(',').any(|candidate| {
        let candidate = candidate.trim();
        candidate == "*" || candidate.strip_prefix("W/").unwrap_or(candidate).trim() == etag
    })
}

/// Parse `GET /api/v1/sessions?archived=`: `all` (default) / `true|only` /
/// `exclude|active`. Anything else -> 400 `invalid_query`.
fn parse_archive_filter(query: &HashMap<String, String>) -> Result<SessionArchiveFilter, ApiError> {
    let Some(raw) = query.get("archived").map(|s| s.trim().to_ascii_lowercase()) else {
        return Ok(SessionArchiveFilter::All);
    };
    match raw.as_str() {
        "" | "all" | "false" | "0" => Ok(SessionArchiveFilter::All),
        "true" | "1" | "only" | "archived" => Ok(SessionArchiveFilter::ArchivedOnly),
        "exclude" | "active" | "not_archived" => Ok(SessionArchiveFilter::ExcludeArchived),
        _ => Err(ApiError::bad_request(
            "invalid_query",
            "archived must be one of all, true, only, exclude, active",
        )),
    }
}

/// Parse `GET /api/v1/sessions?pinned=`: `true|1|only` -> Some(true),
/// `false|0` -> Some(false), absent/blank -> None. Anything else -> 400.
fn parse_pinned_filter(query: &HashMap<String, String>) -> Result<Option<bool>, ApiError> {
    let Some(raw) = query.get("pinned").map(|s| s.trim().to_ascii_lowercase()) else {
        return Ok(None);
    };
    match raw.as_str() {
        "" => Ok(None),
        "true" | "1" | "only" => Ok(Some(true)),
        "false" | "0" => Ok(Some(false)),
        _ => Err(ApiError::bad_request(
            "invalid_query",
            "pinned must be true, false, 1, 0 or only",
        )),
    }
}

/// Per-caller read-state key (B-09): `user:<userId>` for user tokens, `admin`
/// for the static admin token.
pub(crate) fn reader_key(caller: &Caller) -> (String, Option<String>) {
    match caller {
        Caller::Admin => ("admin".to_string(), None),
        Caller::User { user_id, .. } => (format!("user:{user_id}"), Some(user_id.clone())),
    }
}

/// Version a caller's read state has before any stored row: above the value
/// old clients synthesized for an unread session (`epoch * 1e9`).
pub(crate) fn initial_read_version(epoch: i64) -> i64 {
    epoch.saturating_mul(1_000_000_000).saturating_add(1)
}

/// Fill per-caller read fields on a `SessionDto`. `unreadCount` is the number
/// of conversation-content rows after the caller's read cursor (computed by
/// [`unread_content_count`]); a caller with no record has `lastReadSeq=0`,
/// `manualUnread=false`, and the epoch's initial version.
fn apply_read_fields(
    dto: &mut SessionDto,
    epoch: i64,
    read: Option<&SessionReadStateRow>,
    unread_count: i64,
) {
    let last_read = read.map(|r| r.last_read_seq).unwrap_or(0);
    dto.last_read_seq = Some(last_read);
    dto.manual_unread = Some(read.map(|r| r.manual_unread).unwrap_or(false));
    dto.read_state_version = Some(
        read.map(|r| r.version)
            .unwrap_or_else(|| initial_read_version(epoch)),
    );
    dto.unread_count = Some(unread_count);
}

/// How many conversation-content rows of the session's current epoch the
/// caller has not read yet: what an unread badge counts. Counting rows — not
/// subtracting seq numbers (`transcriptSeq - lastReadSeq`) — is the
/// difference between "1 new message" and "2442": streamed deltas between two
/// content events consume seq numbers too.
pub(crate) async fn unread_content_count(
    state: &AppState,
    session_id: &str,
    epoch: i64,
    transcript_seq: i64,
    last_read_seq: i64,
) -> i64 {
    if transcript_seq <= last_read_seq {
        return 0;
    }
    match state
        .store
        .count_content_events_after(session_id, epoch, last_read_seq)
        .await
    {
        Ok(count) => count,
        Err(err) => {
            tracing::warn!(
                error = %err,
                session_id = %session_id,
                "could not count unread content; returning 0 instead of raw seq gap (D8)"
            );
            0
        }
    }
}

/// Whether a session has a turn in hand: a dispatching placeholder (brief,
/// the runner is starting it) or a started turn. Waiting for a machine slot
/// is not an active turn at all: the prompt stays in the durable queue and
/// is described by `promptWait` (`machine_capacity`).
fn apply_active_turn(dto: &mut SessionDto, active: Option<&crate::state::ActiveTurn>) {
    match active {
        Some(turn) => {
            dto.thinking = Some(true);
            dto.active_turn_id = turn.turn_id.clone();
            // `starting` is a brief hand-off before `turn.started`; only a
            // started turn is `running`, and only then is there a start time
            // (dispatch time is never exposed as a work clock).
            dto.active_turn_status =
                Some(if turn.started { "running" } else { "starting" }.to_string());
            dto.active_turn_started_at = turn
                .started
                .then_some(turn.started_at_ms)
                .filter(|started_at| *started_at > 0);
        }
        None => {
            dto.thinking = Some(false);
            dto.active_turn_id = None;
            dto.active_turn_status = None;
            dto.active_turn_started_at = None;
        }
    }
}

/// Fill `statusSummary` on a session DTO built outside the normal list/detail
/// decorator (create, fork, set-mode). Falls back to the empty projection
/// summary for a brand-new session row.
pub(crate) async fn fill_status_summary(state: &AppState, row: &SessionRow, dto: &mut SessionDto) {
    if dto.status_summary.is_some() {
        return;
    }
    dto.status_summary = state
        .store
        .get_session_state(&row.id)
        .await
        .ok()
        .flatten()
        .map(|projection| berry_store::status_summary(&projection))
        .or_else(|| {
            Some(berry_store::status_summary(
                &berry_store::SessionStateProjection::default(),
            ))
        });
}

pub(crate) async fn decorate_session_dto_for_caller(
    state: &AppState,
    caller: &Caller,
    row: &SessionRow,
) -> Result<SessionDto, ApiError> {
    let (reader, _) = reader_key(caller);
    let read = state
        .store
        .get_read_state(&row.id, &reader)
        .await
        .map_err(ApiError::from_store)?;
    let mut dto = crate::session_view::session_dto(row, false);
    let last_read = read.as_ref().map(|r| r.last_read_seq).unwrap_or(0);
    let unread =
        unread_content_count(state, &row.id, row.epoch, row.transcript_seq, last_read).await;
    apply_read_fields(&mut dto, row.epoch, read.as_ref(), unread);
    let active = state.active_turns.read().await.get(&row.id).cloned();
    apply_active_turn(&mut dto, active.as_ref());
    dto.status_summary = state
        .store
        .get_session_state(&row.id)
        .await
        .ok()
        .flatten()
        .map(|projection| berry_store::status_summary(&projection));
    crate::availability::MachineDirectory::snapshot(state)
        .await
        .decorate(&mut dto, row);
    decorate_tasks(state, &mut dto, &row.id).await;
    Ok(dto)
}

/// Put a session's active-task count and next due time on its DTO (C-06).
async fn decorate_tasks(state: &AppState, dto: &mut SessionDto, session_id: &str) {
    match state.store.session_task_summaries().await {
        Ok(summaries) => {
            if let Some(summary) = summaries.iter().find(|s| s.session_id == session_id) {
                dto.active_task_count = Some(summary.active_count);
                dto.next_task_run_at = summary.next_run_at;
            }
        }
        Err(err) => tracing::debug!(error = %err, "session task summaries unavailable"),
    }
}

/// Fetch a session the caller may see. A session in another namespace is
/// reported exactly like a missing one (404 `session_not_found`).
pub(crate) async fn fetch_session_for_caller(
    state: &AppState,
    caller: &Caller,
    id: &str,
) -> Result<SessionRow, ApiError> {
    let row = state
        .store
        .get_session(id)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| {
            ApiError::not_found("session_not_found", format!("session {id} not found"))
        })?;
    if !caller.can_access_session(&row) {
        return Err(ApiError::not_found(
            "session_not_found",
            format!("session {id} not found"),
        ));
    }
    Ok(row)
}

async fn get_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let row = fetch_session_for_caller(&state, &caller, &id).await?;
    let dto = decorate_session_dto_for_caller(&state, &caller, &row).await?;
    Ok(Json(json!({"session": dto})))
}

/// Maximum characters accepted for a manual session title (`PATCH`).
pub(crate) const MAX_SESSION_TITLE_CHARS: usize = 200;
/// Maximum characters for an automatically suggested title (B-07).
const AUTO_TITLE_MAX_CHARS: usize = 60;

/// Build a short automatic title from the first user prompt (B-07): collapse
/// whitespace, skip empty input and slash commands, truncate to
/// `AUTO_TITLE_MAX_CHARS` with a trailing `…`.
pub(crate) fn derive_prompt_title(prompt: &str) -> Option<String> {
    let normalized = prompt.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = normalized.trim();
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return None;
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= AUTO_TITLE_MAX_CHARS {
        Some(trimmed.to_string())
    } else {
        let mut out: String = chars[..AUTO_TITLE_MAX_CHARS - 1].iter().collect();
        out = out.trim_end().to_string();
        out.push('…');
        Some(out)
    }
}

/// Append + broadcast a `session.title.changed` event (hub source, state
/// channel) with a unique event id so consecutive renames never dedupe.
pub(crate) async fn append_title_changed_event(
    state: &AppState,
    session_id: &str,
    title: &str,
) -> Result<(), ApiError> {
    let event = hub_event(
        session_id,
        &state.gen_id("title"),
        BerryEventPayload::SessionTitleChanged {
            title: title.to_string(),
            previous_title: None,
            actor: Some("hub_auto".into()),
            reason: Some("auto_title".into()),
            cleared: Some(title.is_empty()),
            applied: Some(true),
            locked: Some(false),
            rename_id: Some(state.gen_id("rename")),
        },
        Channel::State,
    );
    append_and_broadcast_event(state, session_id, event)
        .await
        .map(|_| ())
}

/// B-07 best-effort automatic title on the first prompt: only when the
/// session has no title and is not manually locked. Never fails the prompt.
pub(crate) async fn maybe_auto_title(state: &AppState, session: &SessionRow, prompt: &str) {
    let has_title = session
        .title
        .as_deref()
        .map(|t| !t.trim().is_empty())
        .unwrap_or(false);
    if has_title || session.title_locked {
        return;
    }
    let Some(title) = derive_prompt_title(prompt) else {
        return;
    };
    match state
        .store
        .auto_set_session_title(&session.id, &title)
        .await
    {
        Ok(true) => {
            if let Err(err) = append_title_changed_event(state, &session.id, &title).await {
                tracing::warn!(error = %err, session_id = %session.id, "failed to append auto title event");
            }
        }
        Ok(false) => {}
        Err(err) => {
            tracing::warn!(error = %err, session_id = %session.id, "failed to set automatic session title");
        }
    }
    // Berry 2.1 (`HB-P5`): when `BERRY_TITLE_LLM_URL` is configured, asynchronously
    // refine the initial substring title using the low-cost LLM channel while
    // strictly obeying `title_locked`.
    if std::env::var("BERRY_TITLE_LLM_URL")
        .ok()
        .is_some_and(|v| !v.trim().is_empty())
    {
        let state = state.clone();
        let session_id = session.id.clone();
        let snippet = prompt.chars().take(600).collect::<String>();
        tokio::spawn(async move {
            let Some(suggested) = request_llm_title(&snippet).await else {
                return;
            };
            let Ok(Some(current)) = state.store.get_session(&session_id).await else {
                return;
            };
            if current.title_locked {
                return;
            }
            let Ok(res) = sqlx::query(
                "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND title_locked = 0",
            )
            .bind(&suggested)
            .bind(crate::state::now_ms())
            .bind(&session_id)
            .execute(state.store.pool())
            .await
            else {
                return;
            };
            if res.rows_affected() > 0 {
                let _ = append_title_changed_event(&state, &session_id, &suggested).await;
            }
        });
    }
}

/// `POST /api/v1/sessions/{id}/title-suggestion` (`HB-P5`): synthesize a concise
/// session title via the configured low-cost LLM channel (`BERRY_TITLE_LLM_URL`)
/// or fall back cleanly to `derive_prompt_title` on recent session messages.
async fn suggest_session_title(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let caller = crate::http::require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let messages = state
        .store
        .list_messages(&id, 6, None)
        .await
        .map_err(ApiError::from_store)?;
    let mut transcript = String::new();
    let mut first_user = String::new();
    for msg in &messages {
        let role = msg.role.as_deref().unwrap_or("user");
        let text = msg
            .content
            .get("text")
            .and_then(Value::as_str)
            .or_else(|| msg.content.as_str())
            .unwrap_or("")
            .trim();
        if text.is_empty() {
            continue;
        }
        if first_user.is_empty() && role == "user" {
            first_user = text.to_string();
        }
        transcript.push_str(role);
        transcript.push_str(": ");
        transcript.extend(text.chars().take(240));
        transcript.push('\n');
    }
    let suggested = if !transcript.trim().is_empty() {
        request_llm_title(&transcript).await
    } else {
        None
    };
    let title = suggested
        .or_else(|| derive_prompt_title(&first_user))
        .or_else(|| {
            session
                .title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "New session".to_string());
    Ok(Json(json!({ "title": title })))
}

async fn request_llm_title(snippet: &str) -> Option<String> {
    let base_url = std::env::var("BERRY_TITLE_LLM_URL").ok()?;
    let base_url = base_url.trim().trim_end_matches('/');
    if base_url.is_empty() {
        return None;
    }
    let model = std::env::var("BERRY_TITLE_LLM_MODEL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "glm-5.3-flash".to_string());
    let api_key = std::env::var("BERRY_TITLE_LLM_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let endpoint = if base_url.ends_with("/chat/completions") {
        base_url.to_string()
    } else {
        format!("{base_url}/chat/completions")
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .ok()?;
    let mut req = client.post(endpoint).json(&json!({
        "model": model,
        "max_tokens": 32,
        "temperature": 0.2,
        "messages": [
            {
                "role": "system",
                "content": "Generate a concise chat title (<= 36 chars, same language as user, no quotes, no trailing punctuation)."
            },
            {
                "role": "user",
                "content": snippet.chars().take(800).collect::<String>()
            }
        ]
    }));
    if let Some(key) = api_key {
        req = req.bearer_auth(key);
    }
    let resp = req.send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let payload: Value = resp.json().await.ok()?;
    let raw = payload
        .pointer("/choices/0/message/content")
        .and_then(Value::as_str)?;
    let cleaned = raw
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches(|c| matches!(c, '"' | '\'' | '`' | '“' | '”' | '《' | '》'))
        .trim();
    if cleaned.is_empty() {
        return None;
    }
    Some(cleaned.chars().take(48).collect())
}

async fn patch_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<PatchSessionRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let req = parse_json(body)?;
    let existing = fetch_session_for_caller(&state, &caller, &id).await?;
    if let Some(status) = req.status.as_deref()
        && !ALLOWED_SESSION_STATUSES.contains(&status)
    {
        return Err(ApiError::bad_request(
            "invalid_status",
            format!(
                "status must be one of {}",
                ALLOWED_SESSION_STATUSES.join(", ")
            ),
        ));
    }
    // Validate the title before any field is written (no partial updates).
    if let Some(raw) = &req.title {
        let trimmed = raw.trim();
        if trimmed.chars().count() > MAX_SESSION_TITLE_CHARS {
            return Err(ApiError::bad_request(
                "invalid_title",
                format!("title must be at most {MAX_SESSION_TITLE_CHARS} characters"),
            ));
        }
    }
    // A metadata that is not an object names no keys: refused before any field
    // is written, with the rest.
    for (field, metadata) in [
        ("metadata", req.metadata.as_ref()),
        ("metadataPatch", req.metadata_patch.as_ref()),
    ] {
        if metadata.is_some_and(|metadata| !metadata.is_object()) {
            return Err(ApiError::bad_request(
                "invalid_metadata",
                format!("{field} must be an object"),
            ));
        }
    }
    let now = now_ms();
    let previous_title = existing.title.clone();
    let previous_model = existing.model.clone();
    let previous_source_id = existing
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get("modelSourceId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let mut manual_title_event: Option<String> = None;

    // Manual rename / clear: the row update below is mirrored by a
    // session.title.changed event (W5-6) so every surface and the event log
    // agree on the title and its lock state. Non-empty sets the title and
    // locks it; empty clears it and releases the lock.
    if let Some(raw) = &req.title {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            state
                .store
                .clear_session_title(&id)
                .await
                .map_err(ApiError::from_store)?;
        } else {
            state
                .store
                .set_session_title_manual(&id, trimmed)
                .await
                .map_err(ApiError::from_store)?;
        }
        manual_title_event = Some(trimmed.to_string());
    }
    // After the title, so a caller that sends both ends with the lock it asked for.
    if let Some(locked) = req.title_locked {
        sqlx::query("UPDATE sessions SET title_locked = ?, updated_at = ? WHERE id = ?")
            .bind(locked)
            .bind(now)
            .bind(&id)
            .execute(state.store.pool())
            .await
            .map_err(ApiError::from_db)?;
    }
    if let Some(pinned) = req.pinned {
        state
            .store
            .set_session_pinned(&id, pinned)
            .await
            .map_err(ApiError::from_store)?;
    }
    let mut manual_model_event: Option<String> = None;
    if let Some(model) = &req.model {
        sqlx::query("UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?")
            .bind(model)
            .bind(now)
            .bind(&id)
            .execute(state.store.pool())
            .await
            .map_err(ApiError::from_db)?;
        let trimmed = model.trim();
        manual_model_event = Some(if trimmed.is_empty() {
            "default".to_string()
        } else {
            trimmed.to_string()
        });
    }
    if let Some(agent) = &req.agent {
        // T1-4: keep bot home chats aligned with BOT_AGENT_FLAVORS so PATCH
        // cannot bypass the bot creation flavor guard.
        if state
            .store
            .get_bot_by_home_chat(&id)
            .await
            .map_err(ApiError::from_store)?
            .is_some()
            && !crate::bots::BOT_AGENT_FLAVORS.contains(&agent.as_str())
        {
            return Err(ApiError::bad_request(
                "invalid_bot_agent",
                format!(
                    "bot home chat agent must be one of {}",
                    crate::bots::BOT_AGENT_FLAVORS.join(", ")
                ),
            ));
        }
        sqlx::query("UPDATE sessions SET agent = ?, updated_at = ? WHERE id = ?")
            .bind(agent)
            .bind(now)
            .bind(&id)
            .execute(state.store.pool())
            .await
            .map_err(ApiError::from_db)?;
    }
    if let Some(status) = &req.status {
        sqlx::query("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?")
            .bind(status)
            .bind(now)
            .bind(&id)
            .execute(state.store.pool())
            .await
            .map_err(ApiError::from_db)?;
        if status == "archived" {
            // A bot whose home chat is archived can no longer run (G-05).
            crate::bots::home_chat_gone(&state, &id).await;
            // What it wrote is its last word for the sessions waiting on it.
            state.receipts.session_ended(&state, &id).await;
            // An archived session takes no more prompts: a turn of it still
            // running is stopped here — it could not reach a model past this
            // point — and its relay tokens end with it (E-08).
            if crate::queue::active_turn(&state, &id).await.is_some() {
                match dispatch_cancel(&state, &caller, &id, None, Some("archived")).await {
                    Ok(_) => {}
                    Err(err) => tracing::warn!(
                        reason = %err.code,
                        session_id = %id,
                        "a turn of the archived session could not be cancelled"
                    ),
                }
            }
            // What waited behind that turn is cancelled with it: an archived
            // session takes no more prompts, and a queue left in it would keep
            // the session from ever being deleted (`session_busy`). Each is
            // cancelled as its own cancel route would, so its row says so.
            match state.store.list_queued_prompts(&id).await {
                Ok(queued) => {
                    for item in queued {
                        if let Err(err) = crate::queue::cancel_queued_prompt(
                            &state,
                            &existing,
                            &item.client_message_id,
                        )
                        .await
                        {
                            tracing::warn!(
                                reason = %err.code,
                                session_id = %id,
                                client_message_id = %item.client_message_id,
                                "a queued prompt of the archived session could not be cancelled"
                            );
                        }
                    }
                }
                Err(err) => tracing::warn!(
                    error = %err,
                    session_id = %id,
                    "the queue of the archived session could not be read"
                ),
            }
            state.model_catalog.revoke_session(&id).await;
        }
    }
    // L-04: `epoch` is server-owned (advanced only by rewind); the legacy
    // `epoch` body field is intentionally ignored and never written back.
    // (Rewinding an epoch backwards would resurrect superseded events.)
    let _ = req.epoch;
    // A patch of metadata changes the keys it names and leaves the rest as
    // they are — the old hub merged what a writer sent into what it held, and
    // a writer that sends one key must not take the others with it. The merge
    // is the store's own, so writers at the same time keep each other's keys;
    // a key set to null is removed. `metadataPatch` is the same merge for a
    // caller that says so, and is applied after `metadata` when both are sent.
    for metadata in [&req.metadata, &req.metadata_patch].into_iter().flatten() {
        state
            .store
            .patch_session_metadata(&id, metadata)
            .await
            .map_err(ApiError::from_store)?;
    }
    let row = fetch_session_for_caller(&state, &caller, &id).await?;
    if let Some(new_title) = manual_title_event
        && previous_title.as_deref().unwrap_or("") != new_title
        && let Err(err) = crate::session_events::emit_title_changed(
            &state,
            &id,
            &new_title,
            previous_title.as_deref(),
            "user",
        )
        .await
    {
        tracing::warn!(error = ?err, session_id = %id, "failed to append manual title event");
    }
    if let Some(new_model) = manual_model_event
        && previous_model.as_deref().unwrap_or("default") != new_model
    {
        let transition = crate::session_events::user_model_transition(
            &id,
            previous_model.as_deref(),
            Some(new_model.as_str()),
            previous_source_id.as_deref(),
            None,
            &state.gen_id("model"),
            "applied",
        );
        if let Err(err) =
            crate::session_events::emit_model_transition(&state, &id, transition).await
        {
            tracing::warn!(error = ?err, session_id = %id, "failed to append PATCH model event");
        }
    }
    let dto = decorate_session_dto_for_caller(&state, &caller, &row).await?;
    crate::list_changes::note(&state, &row.namespace, &row.id, "session").await;
    Ok(Json(json!({"session": dto})))
}

/// `DELETE /api/v1/sessions/{id}` -> 204 (B-08).
///
/// Only archived sessions may be hard-deleted (`409 session_not_archived`
/// otherwise); a session with queued prompts or an active turn is refused with
/// `409 session_busy`. The cascade removes every session-owned row
/// (events/heads/messages/search/state/scratchlist/queue/read-state/tombstones/
/// turns/commands/files/observations/session).
async fn delete_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<StatusCode, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let initial = fetch_session_for_caller(&state, &caller, &id).await?;
    let expected = crate::session_fence::FenceExpectation::from_query(&query)?;
    if initial.status != "archived" {
        return Err(ApiError::conflict(
            "session_not_archived",
            "only archived sessions can be deleted; archive the session first",
        ));
    }
    // An archived session's turn was told to stop as it was archived, and
    // its runner says so a moment later: wait for that word rather than
    // refuse a session its owner is done with. The wait runs *outside* the
    // write fence so runner events can still settle the turn.
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    loop {
        let queued = state
            .store
            .count_queued_prompts(&id)
            .await
            .map_err(ApiError::from_store)?;
        let running = crate::queue::active_turn(&state, &id).await.is_some();
        if queued == 0 && !running {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            if queued > 0 {
                return Err(ApiError::conflict(
                    "session_busy",
                    "session has queued prompts or an active turn",
                ));
            }
            // The turn outlived its cancel — its runner is gone, or took no
            // heed — and the session is being deleted: the hub ends it here,
            // outside the write fence (ending a turn may dispatch the next
            // queued prompt and so re-take `queue_gate`).
            crate::queue::abandon_active_turn(&state, &id, "session_deleted").await;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    // Unified write fence (`2.1-W2-03` / `RC-M2`): delete holds `queue_gate`
    // and checks `(expectedEpoch, expectedLastSeq)` before touching anything.
    let (fence, session) = crate::session_fence::SessionFence::enter(&state, &id, expected).await?;
    if session.status != "archived" {
        return Err(ApiError::conflict(
            "session_not_archived",
            "only archived sessions can be deleted; archive the session first",
        ));
    }
    if state
        .store
        .count_queued_prompts(&id)
        .await
        .map_err(ApiError::from_store)?
        > 0
    {
        return Err(ApiError::conflict(
            "session_busy",
            "session has queued prompts or an active turn",
        ));
    }
    if crate::queue::active_turn(&state, &id).await.is_some() {
        // A turn appeared between the wait and the fence (an archived session
        // should take none): refuse rather than end it under `queue_gate`.
        return Err(ApiError::conflict(
            "session_busy",
            "session has an active turn",
        ));
    }
    state.model_catalog.revoke_session(&id).await;
    state.stale_turns.write().await.remove(&id);
    state
        .store
        .delete_session_cascade(&id)
        .await
        .map_err(ApiError::from_store)?;
    drop(fence);
    // The machine's runner forgets the session too — the agent's own session
    // id it kept for it — so that nothing of this conversation is resumed by
    // a later session made under the same id. Best effort: the runner keeps
    // nothing once it is gone.
    crate::session_ops::drop_runner_session(&state, &session).await;
    // Also remove the git worktree the hub created for this session (RC-M7),
    // best effort: a runner that is offline leaves it for the operator.
    crate::machine_local::remove_session_worktree(&state, &session).await;
    crate::bots::home_chat_gone(&state, &id).await;
    state.receipts.forget_session(&state, &id).await;
    crate::list_changes::note(&state, &session.namespace, &id, "session").await;
    Ok(StatusCode::NO_CONTENT)
}
