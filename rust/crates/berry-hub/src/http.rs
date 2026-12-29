//! REST API (`/api/v1`), SSE event stream and router assembly.

use std::collections::HashMap;
use std::convert::Infallible;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware;
use axum::response::IntoResponse;
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use berry_protocol::{
    API_VERSION, AttachmentRef, BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload,
    CancelCommandParams, Channel, CommandResponse, CreateSessionRequest, CreateSessionResponse,
    DeviceDto, DeviceListResponse, EventBatchKind, EventCursor, EventIdInput, EventSource,
    ForkSessionRequest, ForkSessionResponse, GoalCommandParams, GoalCommandRequest,
    GoalCommandResponse, GoalRecord, GoalStatus, HealthResponse, HubSnapshotRequired, LoginRequest,
    LoginResponse, MarkSessionReadRequest, MeResponse, MessageDeleteResponse, MessageStateDto,
    MessageStatesRequest, MessageStatesResponse, ModelCatalogResponse, ModelInfo, Origin,
    PROTOCOL_VERSION, PatchSessionRequest, PlanResponseCommandParams, PlanResponseRequest,
    PlanResponseResponse, PromptCommandParams, PromptSession, QueuedPromptActionResponse,
    RegisterDeviceRequest, RegisterRequest, RegisterResponse, RespondPermissionParams,
    RespondQuestionParams, RewindSessionRequest, RewindSessionResponse, SearchResponse,
    SessionConfigCommandParams, SessionDto, SessionListResponse, SessionModeDto,
    SessionQueueResponse, SessionReadStateResponse, SetSessionModeRequest, SetSessionModeResponse,
    SetSessionReadStateRequest, SourceKind, StreamKind, TruncateMessagesRequest,
    UsageSummaryResponse, derive_event_id, methods,
};
use berry_store::{
    DeviceRow, FirstUserOutcome, MachineRow, MessageRow, MessageSearchHit, NewMessage, NewSession,
    RunnerBuildRow, SessionArchiveFilter, SessionListFilter, SessionReadStateRow, SessionRow,
    SessionStateProjection, StoreError, UsageFilter,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::auth::{
    Caller, bearer_from_headers, generate_token, hash_password, refuse_session_tools,
    resolve_caller, sha256_hex, token_matches, verify_password_with_dummy,
};
use crate::catalog::filter_models_for_agent;
use crate::error::ApiError;
use crate::state::{
    ActiveTurn, AppState, CONNECTION_BUFFER, CommandMeta, RunnerHandle, SUBSCRIBER_BUFFER,
    Subscriber, now_ms, remove_subscription,
};
use crate::ws_util::{hub_event_position, notification};

/// Maximum events fetched per SSE replay page (same as WS replay).
const SSE_REPLAY_PAGE_LIMIT: i64 = 500;
/// Hard cap on SSE replay pages before forcing a snapshot.
const SSE_REPLAY_MAX_PAGES: usize = 10;
/// Interval between SSE keep-alive comments (`: ping`).
const SSE_KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
/// Capacity of an SSE connection's lag-notification queue.
const SSE_CONTROL_BUFFER: usize = 8;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/api/v1/auth/register", post(register))
        .route("/api/v1/auth/login", post(login))
        .route("/api/v1/auth/me", get(me))
        .route("/api/v1/auth/logout", post(logout))
        .route("/api/v1/sessions", post(create_session).get(list_sessions))
        .route(
            "/api/v1/sessions/{id}",
            get(get_session).patch(patch_session).delete(delete_session),
        )
        .route("/api/v1/sessions/{id}/fork", post(fork_session))
        .route("/api/v1/sessions/{id}/rewind", post(rewind_session))
        // Session operations (`session_ops`): restart and clear a
        // conversation, read what became of a command.
        .route(
            "/api/v1/sessions/{id}/restart",
            post(crate::session_ops::restart_session),
        )
        .route(
            "/api/v1/sessions/{id}/clear",
            post(crate::session_ops::clear_session),
        )
        .route(
            "/api/v1/commands/{command_id}",
            get(crate::session_ops::get_command),
        )
        .route("/api/v1/sessions/{id}/events", get(list_events))
        .route("/api/v1/sessions/{id}/transcript", get(session_transcript))
        .route(
            "/api/v1/sessions/{id}/timeline",
            get(crate::timeline::handler),
        )
        .route("/api/v1/sessions/{id}/events/stream", get(stream_events))
        .route("/api/v1/sessions/{id}/snapshot", get(get_snapshot))
        .route("/api/v1/sessions/{id}/messages", get(list_messages))
        .route(
            "/api/v1/sessions/{id}/messages/search",
            get(search_session_messages),
        )
        .route(
            "/api/v1/sessions/{id}/messages/truncate",
            post(truncate_session_messages),
        )
        .route(
            "/api/v1/sessions/{id}/messages/{message_id}",
            delete(delete_session_message),
        )
        .route("/api/v1/sessions/{id}/read", post(mark_session_read))
        .route(
            "/api/v1/sessions/{id}/read-state",
            get(get_session_read_state).put(set_session_read_state),
        )
        .route("/api/v1/search", get(search))
        .route("/api/v1/usage", get(usage_summary))
        .route("/api/v1/sessions/{id}/prompt", post(prompt_session))
        .route("/api/v1/sessions/{id}/cancel", post(cancel_session))
        .route("/api/v1/sessions/{id}/queue", get(get_session_queue))
        .route(
            "/api/v1/sessions/{id}/messages/states",
            post(get_session_message_states),
        )
        .route(
            "/api/v1/sessions/{id}/queue/{client_message_id}/cancel",
            post(cancel_queued_session_prompt),
        )
        .route(
            "/api/v1/sessions/{id}/queue/{client_message_id}/steer",
            post(steer_queued_session_prompt),
        )
        // Session tasks (C-06, H-14): the old web's routes, and the same by
        // task id for `berry-runner task`.
        .route(
            "/api/v1/sessions/{id}/tasks",
            get(crate::session_tasks_http::list).post(crate::session_tasks_http::create),
        )
        .route(
            "/api/v1/sessions/{id}/tasks/history",
            get(crate::session_tasks_http::history),
        )
        .route(
            "/api/v1/sessions/{id}/tasks/{task_id}",
            patch(crate::session_tasks_http::update).delete(crate::session_tasks_http::delete),
        )
        .route(
            "/api/v1/sessions/{id}/tasks/{task_id}/run",
            post(crate::session_tasks_http::run_now),
        )
        .route(
            "/api/v1/session-tasks",
            get(crate::session_tasks_http::list_all),
        )
        .route(
            "/api/v1/session-tasks/{task_id}",
            patch(crate::session_tasks_http::update_any)
                .delete(crate::session_tasks_http::delete_any),
        )
        .route(
            "/api/v1/sessions/{id}/permissions/{request_id}",
            post(respond_permission),
        )
        .route(
            "/api/v1/sessions/{id}/questions/{request_id}",
            post(respond_question),
        )
        .route("/api/v1/sessions/{id}/mode", post(set_session_mode))
        .route("/api/v1/sessions/{id}/goal", post(goal_command))
        .route("/api/v1/sessions/{id}/plan/approve", post(respond_plan))
        .route("/api/v1/machines", get(list_machines))
        .route(
            "/api/v1/machines/{id}",
            get(get_machine).patch(crate::session_ops::patch_machine),
        )
        // What a session's machine does for the client (`machine_local`):
        // skills, slash commands, directories, files, Git.
        .merge(crate::machine_local::router())
        .merge(crate::bots::router())
        // What a session's own tools may do: rename it (`session_tools`).
        .merge(crate::session_tools::router())
        .merge(crate::receipts::router())
        .merge(crate::drafts::router())
        .merge(crate::session_restarts::router())
        // The builds of the runner the hub keeps, and a machine's runner
        // brought to one (`runner_builds`).
        .merge(crate::runner_builds::router())
        .route("/api/v1/models", get(list_models))
        .route("/api/v1/devices", post(register_device).get(list_devices))
        .route("/api/v1/devices/{id}", delete(delete_device))
        .merge(crate::mcp_http::router())
        // Browsers that asked to be woken by a push (`push`).
        .merge(crate::push::router())
        // What the hub tells a person through, and what became of each channel (`notify`).
        .merge(crate::notify::router())
        // --- auxiliary routes (G-10..G-15) ---------------------------------
        .route("/api/v1/bootstrap", get(crate::bootstrap::bootstrap))
        .route("/api/v1/features", get(crate::bootstrap::features))
        .route(
            "/api/v1/hub/settings",
            get(crate::bootstrap::get_hub_settings).put(crate::bootstrap::put_hub_settings),
        )
        .route("/api/v1/hub/audit", get(crate::bootstrap::list_hub_audit))
        .route(
            "/api/v1/agent/directory",
            get(crate::directory::agent_directory),
        )
        .route("/api/v1/bind/codes", post(crate::bind::create_bind_code))
        .route(
            "/api/v1/bind/codes/{code}",
            get(crate::bind::get_bind_code_status),
        )
        .route("/api/v1/bind/complete", post(crate::bind::complete_bind))
        .route("/api/v1/maintenance/prune", post(crate::maintenance::prune))
        .route(
            "/api/v1/maintenance/status",
            get(crate::maintenance::status),
        )
        .route("/api/v1/activity", get(crate::activity::activity))
        .route(
            "/api/v1/sessions/{id}/observations",
            get(crate::activity::session_observations),
        )
        .route(
            "/api/v1/telemetry/events",
            post(crate::telemetry::ingest_events).get(crate::telemetry::list_events),
        )
        .route("/api/v1/telemetry/summary", get(crate::telemetry::summary))
        .merge(files_router())
        // --- model catalog, pickers and relay (E-07, E-08, H-12) -----------
        .merge(crate::model_catalog_http::router())
        .route(
            "/api/v1/relay/{agent}/{gateway}/{*tail}",
            axum::routing::any(crate::relay::relay),
        )
        .route("/ws/v1/runner", get(crate::ws_runner::runner_ws_handler))
        .route("/ws/v1/client", get(crate::ws_client::client_ws_handler))
        .route("/ws/v1/terminal", get(crate::terminal::terminal_ws_handler))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            crate::http_guard::guard_middleware,
        ))
        .with_state(state)
}

/// File / attachment / scratchlist routes (F-01..F-05). Registered without an
/// axum `DefaultBodyLimit` because upload/chunk handlers read the raw `Body`
/// themselves with the configured `BERRY_MAX_UPLOAD_BYTES` /
/// `BERRY_UPLOAD_CHUNK_BYTES` limits (mapping overflow to 413).
fn files_router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/files",
            post(crate::files::upload_file).get(crate::files::list_files),
        )
        .route(
            "/api/v1/files/{id}",
            get(crate::files::get_file).delete(crate::files::delete_file),
        )
        .route(
            "/api/v1/files/{id}/content",
            get(crate::files::download_file),
        )
        .route("/api/v1/files/uploads", post(crate::files::init_upload))
        .route(
            "/api/v1/files/uploads/{id}/chunks/{index}",
            put(crate::files::upload_chunk),
        )
        .route(
            "/api/v1/files/uploads/{id}/complete",
            post(crate::files::complete_upload),
        )
        .route(
            "/api/v1/files/uploads/{id}",
            delete(crate::files::abort_upload),
        )
        .route(
            "/api/v1/sessions/{id}/scratchlist",
            get(crate::files::get_scratchlist).put(crate::files::put_scratchlist),
        )
}

/// Resolve the request's client credentials to a [`Caller`]. Accepts the
/// static admin token or a valid user token from `auth_tokens` — not the
/// token of a session's tools, which opens only its own route.
pub(crate) async fn require_client(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Caller, ApiError> {
    refuse_session_tools(resolve_caller(state, bearer_from_headers(headers).as_deref()).await?)
}

/// Client auth for transports that cannot set an `Authorization` header on
/// their own (SSE `EventSource`): Bearer header first, then `?token=`.
async fn require_client_or_query(
    state: &AppState,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Caller, ApiError> {
    let token = bearer_from_headers(headers).or_else(|| {
        query
            .get("token")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    refuse_session_tools(resolve_caller(state, token.as_deref()).await?)
}

/// List filters: users are pinned to their own namespace; admins use the
/// requested namespace (or none = all).
pub(crate) fn effective_namespace(caller: &Caller, requested: Option<&str>) -> Option<String> {
    match caller {
        Caller::Admin => requested.map(str::to_string),
        Caller::User { namespace, .. } => Some(namespace.clone()),
    }
}

pub(crate) fn parse_json<T: DeserializeOwned>(
    body: Result<Json<T>, JsonRejection>,
) -> Result<T, ApiError> {
    match body {
        Ok(Json(value)) => Ok(value),
        Err(rejection) => Err(ApiError::bad_request(
            "invalid_request",
            rejection.body_text(),
        )),
    }
}

pub(crate) fn parse_limit(query: &HashMap<String, String>, default: i64) -> i64 {
    query
        .get("limit")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(default)
        .clamp(1, 500)
}

/// Maximum `prompt` size accepted by prompt dispatch (256 KiB, UTF-8 bytes).
pub(crate) const MAX_PROMPT_BYTES: usize = 256 * 1024;
/// Maximum `clientMessageId` length in characters (`messages.id` is
/// VARCHAR(64)).
pub(crate) const MAX_CLIENT_MESSAGE_ID_CHARS: usize = 64;
/// Maximum serialized JSON size of a permission response `payload` (L-11).
pub(crate) const MAX_PERMISSION_PAYLOAD_BYTES: usize = 64 * 1024;
/// Maximum serialized JSON size of a question response `answers` value (L-11).
pub(crate) const MAX_QUESTION_ANSWERS_BYTES: usize = 64 * 1024;

/// Reject an optional JSON payload whose serialized size exceeds `max_bytes`
/// with 400 `invalid_payload` (L-11).
fn validate_json_payload_size(
    field: &str,
    value: Option<&Value>,
    max_bytes: usize,
) -> Result<(), ApiError> {
    let Some(value) = value else {
        return Ok(());
    };
    let len = serde_json::to_vec(value)
        .map_err(|_| {
            ApiError::bad_request("invalid_payload", format!("{field} is not serializable"))
        })?
        .len();
    if len > max_bytes {
        return Err(ApiError::bad_request(
            "invalid_payload",
            format!("{field} must be at most {max_bytes} bytes when serialized (got {len})"),
        ));
    }
    Ok(())
}
/// Maximum client-chosen session id (`newId` / `sessionId`) length.
const CLIENT_SESSION_ID_MAX_CHARS: usize = 64;
/// Allowed status values for `PATCH /api/v1/sessions/{id}`.
const ALLOWED_SESSION_STATUSES: &[&str] =
    &["active", "archived", "completed", "failed", "cancelled"];

/// Namespace names accepted for admin registration: `[A-Za-z0-9_.-]{1,64}`.
pub(crate) fn is_valid_namespace(namespace: &str) -> bool {
    let len = namespace.chars().count();
    (1..=64).contains(&len)
        && namespace
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Validate a client-chosen session id (`sessionId` on create, `newId` on
/// fork): non-empty, at most 64 characters, `[A-Za-z0-9_.:-]` only.
pub(crate) fn validate_client_session_id(field: &str, value: &str) -> Result<(), ApiError> {
    let len = value.chars().count();
    let valid = (1..=CLIENT_SESSION_ID_MAX_CHARS).contains(&len)
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'));
    if valid {
        Ok(())
    } else {
        Err(ApiError::bad_request(
            "invalid_request",
            format!(
                "{field} must be 1-{CLIENT_SESSION_ID_MAX_CHARS} characters of [A-Za-z0-9_.:-]"
            ),
        ))
    }
}

/// Validate `prompt` size / `clientMessageId` length shared by REST and WS
/// prompt dispatch.
pub(crate) fn validate_prompt_fields(
    prompt: &str,
    client_message_id: Option<&str>,
) -> Result<(), ApiError> {
    if prompt.len() > MAX_PROMPT_BYTES {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("prompt must be at most {MAX_PROMPT_BYTES} bytes"),
        ));
    }
    if let Some(cid) = client_message_id
        && cid.trim().chars().count() > MAX_CLIENT_MESSAGE_ID_CHARS
    {
        return Err(ApiError::bad_request(
            "invalid_client_message_id",
            format!("clientMessageId must be at most {MAX_CLIENT_MESSAGE_ID_CHARS} characters"),
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

/// The name of this build — the commit it was built from, written by `build.rs`
/// from `BERRY_BUILD_LABEL`; empty for a build made without one.
pub fn build_label() -> &'static str {
    include_str!(concat!(env!("OUT_DIR"), "/build_label.txt")).trim()
}

/// What `/health` answers: the protocol's health plus the build's name, so that
/// the deploy gate can tell whether the hub answering is the build it put on.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthWithBuild {
    #[serde(flatten)]
    health: HealthResponse,
    build: &'static str,
}

async fn health(State(state): State<AppState>) -> Json<HealthWithBuild> {
    let db_ok = state.store.ping().await.is_ok();
    Json(HealthWithBuild {
        health: HealthResponse {
            status: if db_ok { "ok" } else { "degraded" }.to_string(),
            version: state.config.hub_version.clone(),
            protocol_version: PROTOCOL_VERSION,
            api_version: API_VERSION,
            db_ok,
        },
        build: build_label(),
    })
}

// ---------------------------------------------------------------------------
// Auth (multi-user: register / login / me / logout)
// ---------------------------------------------------------------------------

/// `POST /api/v1/auth/register` -> 201 `{user: UserDto}`.
///
/// Two paths:
/// - **Admin token** (`BERRY_CLIENT_TOKEN` / `BERRY_HUB_TOKEN`): may register
///   a user in any namespace matching `[A-Za-z0-9_.-]{1,64}` (default
///   `"default"`); invalid namespace -> 400 `invalid_namespace`.
/// - **Anonymous** (no/invalid token): allowed only while no users exist; the
///   very first user is pinned to namespace `"default"` (a different
///   requested namespace -> 400 `invalid_namespace`). The check-then-insert is
///   serialized by a MySQL named lock (`create_first_user_if_none`), so
///   concurrent anonymous requests yield exactly one 201 and the rest 403
///   `forbidden`. Once any user exists anonymous registration is always 403.
///
/// Duplicate username -> 409 `username_taken`.
async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<RegisterRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<RegisterResponse>), ApiError> {
    let token = bearer_from_headers(&headers);
    let is_admin = token_matches(state.config.client_token.as_deref(), token.as_deref());
    let req = parse_json(body)?;
    let username = req.username.trim().to_string();
    state.auth_rate_limit.check("register", &username)?;
    if username.is_empty() || username.chars().count() > 191 {
        return Err(ApiError::bad_request(
            "invalid_username",
            "username must be 1-191 characters",
        ));
    }
    let password = req.password;
    let password_len = password.chars().count();
    if !(8..=256).contains(&password_len) {
        return Err(ApiError::bad_request(
            "invalid_password",
            "password must be 8-256 characters",
        ));
    }
    let requested_namespace = req
        .namespace
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if is_admin {
        let namespace = requested_namespace.unwrap_or("default").to_string();
        if !is_valid_namespace(&namespace) {
            return Err(ApiError::bad_request(
                "invalid_namespace",
                "namespace must match [A-Za-z0-9_.-]{1,64}",
            ));
        }
        let password_hash = hash_password(&password).map_err(|err| {
            tracing::error!(error = %err, "password hashing failed");
            ApiError::internal("failed to hash password")
        })?;
        let user = match state
            .store
            .create_user(&namespace, &username, &password_hash)
            .await
        {
            Ok(user) => user,
            Err(StoreError::Conflict(_)) => {
                return Err(ApiError::conflict(
                    "username_taken",
                    format!("username {username} is already taken"),
                ));
            }
            Err(err) => return Err(ApiError::from_store(err)),
        };
        return Ok((
            StatusCode::CREATED,
            Json(RegisterResponse {
                user: user.to_dto(),
            }),
        ));
    }

    // Anonymous path: fast-path 403 once users exist (avoids Argon2 work for
    // the flood of anonymous registers).
    let user_count = state
        .store
        .count_users()
        .await
        .map_err(ApiError::from_store)?;
    if user_count > 0 {
        if !crate::bootstrap::registration_enabled(&state).await {
            return Err(ApiError::forbidden(
                "forbidden",
                "registration is disabled on this hub",
            ));
        }
        return Err(ApiError::forbidden(
            "forbidden",
            "registration requires an admin token once users exist",
        ));
    }
    if let Some(namespace) = requested_namespace
        && namespace != "default"
    {
        return Err(ApiError::bad_request(
            "invalid_namespace",
            "the first user must be created in the default namespace",
        ));
    }
    let password_hash = hash_password(&password).map_err(|err| {
        tracing::error!(error = %err, "password hashing failed");
        ApiError::internal("failed to hash password")
    })?;
    match state
        .store
        .create_first_user_if_none("default", &username, &password_hash)
        .await
    {
        Ok(FirstUserOutcome::Created(user)) => Ok((
            StatusCode::CREATED,
            Json(RegisterResponse {
                user: user.to_dto(),
            }),
        )),
        Ok(FirstUserOutcome::AlreadyExists) => Err(ApiError::forbidden(
            "forbidden",
            "registration requires an admin token once users exist",
        )),
        Err(StoreError::Conflict(_)) => Err(ApiError::conflict(
            "username_taken",
            format!("username {username} is already taken"),
        )),
        Err(err) => Err(ApiError::from_store(err)),
    }
}

/// `POST /api/v1/auth/login` -> 200 `{accessToken, expiresAt?, user}`.
/// Unknown user and wrong password are indistinguishable: 401
/// `invalid_credentials` (unknown users still run a dummy Argon2 verify so
/// timing does not reveal existence). Attempts are rate limited per
/// action+username (20/5min by default, configurable via
/// `BERRY_AUTH_RATE_LIMIT_MAX` / `BERRY_AUTH_RATE_LIMIT_WINDOW_MS`); over the
/// limit returns 429 `too_many_requests` + `Retry-After`. Issues a user token
/// stored as sha256 hex in `auth_tokens` with `subject_kind = "user"`,
/// `scopes = "client"`.
async fn login(
    State(state): State<AppState>,
    body: Result<Json<LoginRequest>, JsonRejection>,
) -> Result<Json<LoginResponse>, ApiError> {
    let req = parse_json(body)?;
    let username = req.username.trim();
    state.auth_rate_limit.check("login", username)?;
    let invalid = || {
        ApiError::new(
            StatusCode::UNAUTHORIZED,
            "invalid_credentials",
            "invalid username or password",
        )
    };
    if username.is_empty() {
        return Err(invalid());
    }
    let found = state
        .store
        .get_user_by_username(username)
        .await
        .map_err(ApiError::from_store)?;
    let Some(found) = found else {
        let _ = verify_password_with_dummy(&req.password, None);
        return Err(invalid());
    };
    if !verify_password_with_dummy(&req.password, found.password_hash.as_deref()) {
        return Err(invalid());
    }

    let access_token = generate_token();
    let token_hash = sha256_hex(&access_token);
    let ttl_ms = state.config.auth_token_ttl_days.saturating_mul(86_400_000) as i64;
    let now = now_ms();
    let expires_at = Some(now.saturating_add(ttl_ms));
    state
        .store
        .create_auth_token(
            "user",
            &found.id,
            Some(&found.namespace),
            &token_hash,
            "client",
            expires_at,
        )
        .await
        .map_err(ApiError::from_store)?;

    // L-01 token hygiene (best effort): drop expired token rows and cap the
    // number of tokens kept per user (newest kept, oldest deleted).
    if let Err(err) = state.store.delete_expired_tokens(now).await {
        tracing::warn!(error = %err, "failed to delete expired auth tokens");
    }
    let max_tokens = state.config.auth_max_tokens_per_user;
    if max_tokens > 0
        && let Err(err) = state
            .store
            .prune_excess_tokens("user", &found.id, max_tokens)
            .await
    {
        tracing::warn!(error = %err, user_id = %found.id, "failed to prune excess auth tokens");
    }

    Ok(Json(LoginResponse {
        access_token,
        expires_at,
        user: found.without_hash().to_dto(),
    }))
}

/// `GET /api/v1/auth/me`: static admin -> `{user: null, scopes: "admin"}`;
/// user token -> `{user, scopes: "client", namespace}`.
async fn me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MeResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    match caller {
        Caller::Admin => Ok(Json(MeResponse {
            user: None,
            scopes: "admin".to_string(),
            namespace: None,
        })),
        Caller::User {
            user_id,
            namespace,
            scopes,
            ..
        } => {
            let user = state
                .store
                .get_user(&user_id)
                .await
                .map_err(ApiError::from_store)?
                .ok_or_else(|| ApiError::unauthorized("invalid or missing bearer token"))?;
            Ok(Json(MeResponse {
                user: Some(user.to_dto()),
                scopes,
                namespace: Some(namespace),
            }))
        }
    }
}

/// `POST /api/v1/auth/logout` -> 204. Revokes the presented user token;
/// static admin tokens are stateless config values, so logout is a no-op 204.
async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<StatusCode, ApiError> {
    let caller = require_client(&state, &headers).await?;
    if let Caller::User { token_id, .. } = caller {
        state
            .store
            .revoke_token(&token_id)
            .await
            .map_err(ApiError::from_store)?;
    }
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async fn create_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<CreateSessionRequest>, JsonRejection>,
) -> Result<Json<CreateSessionResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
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
    let new = NewSession {
        id: req.session_id,
        namespace: Some(namespace),
        machine_id: req.machine_id,
        tag: req.tag,
        agent: req.agent,
        model: req.model,
        cwd: req.cwd,
        metadata: req.metadata,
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
    Ok(Json(CreateSessionResponse {
        session: crate::session_view::session_dto(&row, false),
    }))
}

async fn list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<axum::response::Response, ApiError> {
    let caller = require_client(&state, &headers).await?;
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
    let mut sessions = Vec::with_capacity(rows.len());
    for row in &rows {
        // A row of the list leaves out what only the session's page reads.
        let mut dto = crate::session_view::session_dto(row, true);
        let read = read_states.get(&row.id);
        let last_read = read.map(|r| r.last_read_seq).unwrap_or(0);
        let unread =
            unread_content_count(&state, &row.id, row.epoch, row.transcript_seq, last_read).await;
        apply_read_fields(&mut dto, row.epoch, read, unread);
        apply_active_turn(&mut dto, active_turns.get(&row.id));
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
        return Ok(axum::response::Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header("etag", etag)
            .body(axum::body::Body::empty())
            .map_err(|_| ApiError::internal("failed to build 304 response"))?);
    }
    Ok(axum::response::Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "application/json")
        .header("etag", etag)
        .body(axum::body::Body::from(body))
        .map_err(|_| ApiError::internal("failed to build sessions response"))?)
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
fn reader_key(caller: &Caller) -> (String, Option<String>) {
    match caller {
        Caller::Admin => ("admin".to_string(), None),
        Caller::User { user_id, .. } => (format!("user:{user_id}"), Some(user_id.clone())),
    }
}

/// Version a caller's read state has before any stored row: above the value
/// old clients synthesized for an unread session (`epoch * 1e9`).
fn initial_read_version(epoch: i64) -> i64 {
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
async fn unread_content_count(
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
                "could not count unread content; falling back to the revision gap"
            );
            transcript_seq - last_read_seq
        }
    }
}

/// Whether a session has an active turn (including a dispatched prompt whose
/// `turn.started` has not arrived yet): what the list's working spinner shows.
fn apply_active_turn(dto: &mut SessionDto, active: Option<&crate::state::ActiveTurn>) {
    match active {
        Some(turn) => {
            dto.thinking = Some(true);
            dto.active_turn_id = turn.turn_id.clone();
            dto.active_turn_status = Some("running".to_string());
            dto.active_turn_started_at = Some(turn.started_at_ms);
        }
        None => {
            dto.thinking = Some(false);
            dto.active_turn_id = None;
            dto.active_turn_status = None;
            dto.active_turn_started_at = None;
        }
    }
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
    let caller = require_client(&state, &headers).await?;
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
async fn append_title_changed_event(
    state: &AppState,
    session_id: &str,
    title: &str,
) -> Result<(), ApiError> {
    let event = hub_event(
        session_id,
        &state.gen_id("title"),
        BerryEventPayload::SessionTitleChanged {
            title: title.to_string(),
        },
        Channel::State,
    );
    append_and_broadcast_event(state, session_id, event)
        .await
        .map(|_| ())
}

/// B-07 best-effort automatic title on the first prompt: only when the
/// session has no title and is not manually locked. Never fails the prompt.
async fn maybe_auto_title(state: &AppState, session: &SessionRow, prompt: &str) {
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
}

async fn patch_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<PatchSessionRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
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

    // Manual rename / clear updates the session row directly (no event is
    // appended; the response carries the updated SessionDto). Non-empty sets
    // the title and locks it; empty clears it and releases the lock.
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
    if let Some(model) = &req.model {
        sqlx::query("UPDATE sessions SET model = ?, updated_at = ? WHERE id = ?")
            .bind(model)
            .bind(now)
            .bind(&id)
            .execute(state.store.pool())
            .await
            .map_err(ApiError::from_db)?;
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
) -> Result<StatusCode, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    if session.status != "archived" {
        return Err(ApiError::conflict(
            "session_not_archived",
            "only archived sessions can be deleted; archive the session first",
        ));
    }
    // An archived session's turn was told to stop as it was archived, and
    // its runner says so a moment later: wait for that word rather than
    // refuse a session its owner is done with.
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
            // heed — and the session is being deleted: the hub ends it.
            crate::queue::abandon_active_turn(&state, &id, "session_deleted").await;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    state.model_catalog.revoke_session(&id).await;
    // The machine's runner forgets the session too — the agent's own session
    // id it kept for it — so that nothing of this conversation is resumed by
    // a later session made under the same id. Best effort: the runner keeps
    // nothing once it is gone.
    crate::session_ops::drop_runner_session(&state, &session).await;
    crate::bots::home_chat_gone(&state, &id).await;
    state.receipts.forget_session(&state, &id).await;
    crate::list_changes::note(&state, &session.namespace, &id, "session").await;
    state
        .store
        .delete_session_cascade(&id)
        .await
        .map_err(ApiError::from_store)?;
    Ok(StatusCode::NO_CONTENT)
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
    let _source = fetch_session_for_caller(&state, &caller, &id).await?;
    // M-10: refuse forks that would copy more than `fork_max_events` events
    // (`0` = unlimited) before any copy is written.
    let max_events = state.config.fork_max_events;
    let max_events = if max_events == 0 {
        None
    } else {
        Some(max_events.min(usize::MAX as u64) as usize)
    };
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
    crate::list_changes::note(&state, &row.namespace, &row.id, "session").await;
    let fresh = fetch_session_for_caller(&state, &caller, &row.id).await?;
    Ok(Json(ForkSessionResponse {
        session: crate::session_view::session_dto(&fresh, false),
    }))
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
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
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
    {
        let _gate = state.queue_gate.lock().await;
        if crate::queue::active_turn(&state, &id).await.is_some() {
            return Err(ApiError::conflict(
                "turn_active",
                format!("session {id} has an active turn; cancel it before rewinding"),
            ));
        }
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
        // A rewind invalidates superseded-turn bookkeeping from the old epoch.
        state.stale_turns.write().await.remove(&id);
        let _ = row;
    }
    // The agent's own session knows the part that was taken back: the next
    // prompt begins a native session of its own, and the runner drops what
    // it cached. What was kept is told to the agent with that next prompt.
    if let Some(agent) = session.agent.as_deref() {
        state
            .store
            .set_session_native_id(&id, agent, None)
            .await
            .map_err(ApiError::from_store)?;
    }
    crate::session_ops::drop_runner_session(&state, &session).await;
    crate::session_ops::seed_history(&state, &id).await?;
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
            numbers.insert(session_id.to_string(), number);
            number
        }
    };
    let next = seeded + 1;
    if let Err(err) = state.store.set_turn_counter(session_id, next as i64).await {
        tracing::warn!(error = %err, session_id, "could not store the turn counter");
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
    let caller = require_client(&state, &headers).await?;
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
    let rows = if by_position {
        let before_at = parse_opt_i64_query(&query, "beforeAt", "invalid_before")?;
        let after_at = parse_opt_i64_query(&query, "afterAt", "invalid_after")?;
        let until_at = parse_opt_i64_query(&query, "untilAt", "invalid_until")?;
        let until_seq = parse_opt_i64_query(&query, "until", "invalid_until")?;
        let before_pos = before_at.map(|at| (at, before.unwrap_or(i64::MAX)));
        let after_pos = after_at.map(|at| (at, after.unwrap_or(0)));
        let until_pos = until_at.map(|at| (at, until_seq.unwrap_or(i64::MAX)));
        state
            .store
            .list_messages_by_position(&id, limit, before_pos, after_pos, until_pos)
            .await
            .map_err(ApiError::from_store)?
    } else {
        state
            .store
            .list_messages_window(&id, limit, before, after)
            .await
            .map_err(ApiError::from_store)?
    };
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
) -> Result<Json<MessageDeleteResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let outcome = state
        .store
        .delete_message(&id, &message_id)
        .await
        .map_err(ApiError::from_store)?;
    if session
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get(crate::session_ops::SEED_HISTORY_KEY))
        .is_some()
    {
        crate::session_ops::seed_history(&state, &id).await?;
    }
    Ok(Json(MessageDeleteResponse {
        deleted_message_ids: outcome.deleted_message_ids,
        deleted_count: outcome.deleted_count,
        expanded_reason: outcome.expanded_reason,
    }))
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
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    if req.from_seq < 0 {
        return Err(ApiError::bad_request(
            "invalid_request",
            "fromSeq must be >= 0",
        ));
    }
    let outcome = state
        .store
        .truncate_messages(&id, req.from_seq)
        .await
        .map_err(ApiError::from_store)?;
    if session
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get(crate::session_ops::SEED_HISTORY_KEY))
        .is_some()
    {
        crate::session_ops::seed_history(&state, &id).await?;
    }
    Ok(Json(MessageDeleteResponse {
        deleted_message_ids: outcome.deleted_message_ids,
        deleted_count: outcome.deleted_count,
        expanded_reason: outcome.expanded_reason,
    }))
}

// ---------------------------------------------------------------------------
// Search (full-text message index + session metadata)
// ---------------------------------------------------------------------------

/// Maximum search query length (characters) accepted by the search endpoints.
const SEARCH_QUERY_MAX_CHARS: usize = 200;
/// Default search result limit.
const SEARCH_LIMIT_DEFAULT: i64 = 20;
/// Upper bound for search results (requests above it are clamped, not rejected).
const SEARCH_LIMIT_MAX: i64 = 100;

fn parse_search_limit(query: &HashMap<String, String>) -> i64 {
    query
        .get("limit")
        .and_then(|s| s.trim().parse::<i64>().ok())
        .unwrap_or(SEARCH_LIMIT_DEFAULT)
        .clamp(1, SEARCH_LIMIT_MAX)
}

fn parse_search_query(query: &HashMap<String, String>) -> Result<String, ApiError> {
    let raw = query
        .get("q")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::bad_request("invalid_query", "q must be a non-empty search query")
        })?;
    if raw.chars().count() > SEARCH_QUERY_MAX_CHARS {
        return Err(ApiError::bad_request(
            "invalid_query",
            format!("q must be at most {SEARCH_QUERY_MAX_CHARS} characters"),
        ));
    }
    Ok(raw.to_string())
}

/// `GET /api/v1/search?q=&limit=&sessionId=`
///
/// Client auth (Admin / User). Users are pinned to their own namespace
/// (`sessions.namespace = user.namespace`); Admin searches every namespace.
/// `q` is required: missing, blank (whitespace only) or longer than 200
/// characters -> 400 `invalid_query`. `limit` defaults to 20 and is clamped to
/// `1..=100`.
///
/// Without `sessionId` this returns session-metadata matches (`tag` / `title`
/// substring) in `sessions` plus full-text message matches in `messages`. With
/// `sessionId` the session is authorized first (another namespace's session is
/// 404 `session_not_found`), `sessions` is empty and only that session's
/// messages are searched.
async fn search(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<SearchResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let q = parse_search_query(&query)?;
    let limit = parse_search_limit(&query);
    let namespace = caller.namespace().map(str::to_string);

    let session_filter = query
        .get("sessionId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if let Some(session_id) = session_filter {
        let _session = fetch_session_for_caller(&state, &caller, session_id).await?;
        let hits = state
            .store
            .search_messages(&q, Some(session_id), namespace.as_deref(), limit)
            .await
            .map_err(ApiError::from_store)?;
        return Ok(Json(SearchResponse {
            sessions: Vec::new(),
            messages: hits.iter().map(MessageSearchHit::to_dto).collect(),
        }));
    }

    let sessions = state
        .store
        .search_sessions(&q, namespace.as_deref(), limit)
        .await
        .map_err(ApiError::from_store)?;
    let hits = state
        .store
        .search_messages(&q, None, namespace.as_deref(), limit)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(SearchResponse {
        sessions: sessions.iter().map(SessionRow::to_dto).collect(),
        messages: hits.iter().map(MessageSearchHit::to_dto).collect(),
    }))
}

/// `GET /api/v1/sessions/{id}/messages/search?q=&limit=`
///
/// Session-scoped full-text message search. Authorization goes through
/// `fetch_session_for_caller` (missing or other-namespace session -> 404
/// `session_not_found`); `q` / `limit` validation matches `/api/v1/search`.
/// Always returns `sessions: []`.
async fn search_session_messages(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<SearchResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let _session = fetch_session_for_caller(&state, &caller, &id).await?;
    let q = parse_search_query(&query)?;
    let limit = parse_search_limit(&query);
    let namespace = caller.namespace().map(str::to_string);
    let hits = state
        .store
        .search_messages(&q, Some(&id), namespace.as_deref(), limit)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(SearchResponse {
        sessions: Vec::new(),
        messages: hits.iter().map(MessageSearchHit::to_dto).collect(),
    }))
}

// ---------------------------------------------------------------------------
// Usage aggregation (`GET /api/v1/usage`)
// ---------------------------------------------------------------------------

fn parse_usage_time(query: &HashMap<String, String>, key: &str) -> Result<Option<i64>, ApiError> {
    let Some(raw) = query.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    raw.parse::<i64>().map(Some).map_err(|_| {
        ApiError::bad_request(
            "invalid_query",
            format!("{key} must be an integer epoch milliseconds"),
        )
    })
}

/// `GET /api/v1/usage?sessionId=&from=&to=&namespace=`
///
/// Client auth (Admin / User). Aggregates `usage.updated` events from
/// `session_events` and returns a top-level [`UsageSummaryResponse`].
///
/// - Users are pinned to their own namespace (a query `namespace` is ignored);
///   Admin may pass `namespace` to scope, or omit it for all namespaces.
/// - `sessionId` authorizes the session first (`fetch_session_for_caller`:
///   missing or other-namespace session -> 404 `session_not_found`) and takes
///   precedence over `namespace` (which is ignored when `sessionId` is set).
/// - `from` / `to` are optional inclusive epoch-millisecond bounds; a
///   non-integer value or `from > to` -> 400 `invalid_query`.
async fn usage_summary(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<UsageSummaryResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let from_ms = parse_usage_time(&query, "from")?;
    let to_ms = parse_usage_time(&query, "to")?;
    if let (Some(from), Some(to)) = (from_ms, to_ms)
        && from > to
    {
        return Err(ApiError::bad_request(
            "invalid_query",
            "from must be less than or equal to to",
        ));
    }

    let session_filter = query
        .get("sessionId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let mut filter = UsageFilter {
        session_id: None,
        namespace: None,
        from_ms,
        to_ms,
    };
    if let Some(session_id) = session_filter {
        let _session = fetch_session_for_caller(&state, &caller, session_id).await?;
        filter.session_id = Some(session_id.to_string());
    } else {
        let requested = query
            .get("namespace")
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        filter.namespace = effective_namespace(&caller, requested);
    }

    let summary = state
        .store
        .aggregate_usage(&filter)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(summary.to_dto()))
}

// ---------------------------------------------------------------------------
// Commands (prompt / cancel)
// ---------------------------------------------------------------------------

/// `POST /api/v1/sessions/{id}/prompt` body. `cwd` from clients is ignored:
/// the hub always dispatches with the session's configured `cwd` (H-01).
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptBody {
    prompt: String,
    #[serde(default)]
    command_id: Option<String>,
    #[serde(default)]
    client_message_id: Option<String>,
    /// Optional attachment refs (F-05): validated against `files` (same
    /// namespace, same/unbound session, count/size caps) before dispatch.
    #[serde(default)]
    attachments: Option<Vec<AttachmentRef>>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelBody {
    #[serde(default)]
    command_id: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RespondPermissionBody {
    #[serde(default)]
    command_id: Option<String>,
    #[serde(default)]
    option_id: Option<String>,
    #[serde(default)]
    payload: Option<Value>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RespondQuestionBody {
    #[serde(default)]
    command_id: Option<String>,
    /// Question/elicitation answer payload; omitted or null declines.
    #[serde(default)]
    answers: Option<Value>,
}

async fn prompt_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<PromptBody>, JsonRejection>,
) -> Result<(StatusCode, Json<CommandResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let body = parse_json(body)?;
    let resp = dispatch_prompt(
        &state,
        &caller,
        &id,
        &body.prompt,
        body.command_id.as_deref(),
        body.client_message_id.as_deref(),
        body.attachments.as_deref().unwrap_or(&[]),
    )
    .await?;
    Ok((StatusCode::ACCEPTED, Json(resp)))
}

async fn cancel_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<CancelBody>, JsonRejection>,
) -> Result<(StatusCode, Json<CommandResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let body = parse_json(body)?;
    let resp = dispatch_cancel(
        &state,
        &caller,
        &id,
        body.command_id.as_deref(),
        body.reason.as_deref(),
    )
    .await?;
    Ok((StatusCode::ACCEPTED, Json(resp)))
}

/// `GET /api/v1/sessions/{id}/queue` — snapshot the session's durable prompt
/// queue (MySQL `session_prompt_queue`) in FIFO order (client auth + namespace
/// check).
async fn get_session_queue(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<SessionQueueResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let _session = fetch_session_for_caller(&state, &caller, &id).await?;
    let items = crate::queue::list_queue(&state, &id).await;
    Ok(Json(SessionQueueResponse { items }))
}

/// `POST /api/v1/sessions/{id}/messages/states` — what became of some
/// prompts by client message id, for a page that still holds them as
/// unconfirmed (client auth + namespace check).
async fn get_session_message_states(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<MessageStatesRequest>, JsonRejection>,
) -> Result<Json<MessageStatesResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let _session = fetch_session_for_caller(&state, &caller, &id).await?;
    let body = parse_json(body)?;
    let mut local_ids: Vec<String> = Vec::with_capacity(body.local_ids.len());
    for local_id in body.local_ids {
        let local_id = local_id.trim().to_string();
        if !local_id.is_empty() && !local_ids.contains(&local_id) {
            local_ids.push(local_id);
        }
        if local_ids.len() >= 1000 {
            break;
        }
    }
    let states = state
        .store
        .list_message_states(&id, &local_ids)
        .await
        .map_err(ApiError::from_store)?
        .into_iter()
        .map(|row| MessageStateDto {
            local_id: row.local_id,
            created_at: row.created_at,
            invoked_at: row.invoked_at,
            delivery_state: row.delivery_state,
        })
        .collect();
    Ok(Json(MessageStatesResponse { states }))
}

/// `POST /api/v1/sessions/{id}/queue/{clientMessageId}/cancel` -> 200
/// `{clientMessageId, state:"cancelled"}`.
async fn cancel_queued_session_prompt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, client_message_id)): Path<(String, String)>,
) -> Result<Json<QueuedPromptActionResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let resp = crate::queue::cancel_queued_prompt(&state, &session, &client_message_id).await?;
    Ok(Json(resp))
}

/// `POST /api/v1/sessions/{id}/queue/{clientMessageId}/steer` -> 200
/// `{clientMessageId, state:"steered"}`.
async fn steer_queued_session_prompt(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, client_message_id)): Path<(String, String)>,
) -> Result<Json<QueuedPromptActionResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let resp = crate::queue::steer_queued_prompt(&state, &session, &client_message_id).await?;
    Ok(Json(resp))
}

/// `POST /api/v1/sessions/{id}/permissions/{request_id}` — relay a client
/// permission decision to the runner that owns the session.
async fn respond_permission(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, request_id)): Path<(String, String)>,
    body: Result<Json<RespondPermissionBody>, JsonRejection>,
) -> Result<(StatusCode, Json<CommandResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let body = parse_json(body)?;
    crate::http_guard::validate_answer_payload_size(body.payload.as_ref())?;
    let resp = dispatch_respond_permission(
        &state,
        &caller,
        &id,
        &request_id,
        body.command_id.as_deref(),
        body.option_id,
        body.payload,
    )
    .await?;
    Ok((StatusCode::ACCEPTED, Json(resp)))
}

/// `POST /api/v1/sessions/{id}/questions/{request_id}` — relay a client's
/// answer (or decline) for a pending question to the runner that owns the
/// session.
async fn respond_question(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, request_id)): Path<(String, String)>,
    body: Result<Json<RespondQuestionBody>, JsonRejection>,
) -> Result<(StatusCode, Json<CommandResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let body = parse_json(body)?;
    crate::http_guard::validate_answer_payload_size(body.answers.as_ref())?;
    if request_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request_id",
            "requestId must not be empty",
        ));
    }
    let resp = dispatch_respond_question(
        &state,
        &caller,
        &id,
        &request_id,
        body.command_id.as_deref(),
        body.answers,
    )
    .await?;
    Ok((StatusCode::ACCEPTED, Json(resp)))
}

// ---------------------------------------------------------------------------
// Session modes (D-03), goal commands (D-05), plan response (D-06)
// ---------------------------------------------------------------------------

/// `commands.command_id` / event marker length limit.
const MAX_COMMAND_ID_CHARS: usize = 128;
/// Legacy `MAX_CODEX_GOAL_OBJECTIVE_CHARS`.
const MAX_GOAL_OBJECTIVE_CHARS: usize = 4000;
/// Maximum plan-approval feedback length (characters).
const MAX_PLAN_FEEDBACK_CHARS: usize = 4000;

fn resolve_command_id(state: &AppState, raw: Option<&str>) -> Result<String, ApiError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => {
            if id.chars().count() > MAX_COMMAND_ID_CHARS {
                Err(ApiError::bad_request(
                    "invalid_request",
                    format!("commandId must be at most {MAX_COMMAND_ID_CHARS} characters"),
                ))
            } else {
                Ok(id.to_string())
            }
        }
        None => Ok(state.gen_id("cmd")),
    }
}

/// Build a hub-originated `BerryEvent` (deterministic id from the native item
/// id + event type so retries with the same commandId dedupe).
fn hub_event(
    session_id: &str,
    native_item_id: &str,
    payload: BerryEventPayload,
    channel: Channel,
) -> BerryEvent {
    let event_id = derive_event_id(&EventIdInput {
        session_id,
        agent: None,
        native_session_id: None,
        native_turn_id: None,
        native_item_id: Some(native_item_id),
        event_type: payload.type_name(),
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
        channel,
        origin: Some(Origin::Live),
        payload,
    }
}

/// Append a hub event (which also folds it into the `session_state`
/// projection inside the append transaction) and broadcast it when newly
/// accepted.
async fn append_and_broadcast_event(
    state: &AppState,
    session_id: &str,
    event: BerryEvent,
) -> Result<BerryEvent, ApiError> {
    let outcome = state
        .store
        .append_event(session_id, event)
        .await
        .map_err(ApiError::from_store)?;
    if !outcome.deduplicated {
        crate::state::broadcast_event(state, session_id, &outcome.event).await;
    }
    Ok(outcome.event)
}

/// `POST /api/v1/sessions/{id}/mode` body `{permissionMode?, interactionMode?,
/// commandId?}` (D-03) -> 200 `SetSessionModeResponse`.
///
/// Validation order: body shape (at least one field) -> vocabulary ->
/// authorization (404 cross-namespace) -> flavor allowlist (400
/// `invalid_permission_mode`) -> machine capability allowlist (409
/// `machine_capability_mismatch`). On success the session columns are updated,
/// a `session.mode.changed` event is appended+broadcast (source `hub`), and an
/// online runner receives `hub.command.session_config` (best effort: offline
/// runners leave `dispatched: false` and apply the persisted mode on resume).
async fn set_session_mode(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<SetSessionModeRequest>, JsonRejection>,
) -> Result<Json<SetSessionModeResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    if req.permission_mode.is_none() && req.interaction_mode.is_none() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "at least one of permissionMode or interactionMode is required",
        ));
    }
    if let Some(pm) = req.permission_mode.as_deref()
        && !crate::modes::is_known_permission_mode(pm)
    {
        return Err(ApiError::bad_request(
            "invalid_permission_mode",
            format!("unknown permissionMode `{pm}`"),
        ));
    }
    if let Some(im) = req.interaction_mode.as_deref()
        && !crate::modes::is_known_interaction_mode(im)
    {
        return Err(ApiError::bad_request(
            "invalid_interaction_mode",
            format!("unknown interactionMode `{im}`"),
        ));
    }
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    if let Some(pm) = req.permission_mode.as_deref() {
        let flavor = crate::modes::flavor_for_session(&session);
        if !crate::modes::is_permission_mode_allowed_for_flavor(pm, &flavor) {
            return Err(ApiError::bad_request(
                "invalid_permission_mode",
                format!("permissionMode `{pm}` is not supported for agent `{flavor}`"),
            ));
        }
    }
    if let Some(machine_id) = session
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        && let Some(machine) = state
            .store
            .get_machine(machine_id)
            .await
            .map_err(ApiError::from_store)?
    {
        if let Some(pm) = req.permission_mode.as_deref()
            && let Some(allowed) = crate::modes::machine_mode_allowlist(
                machine.capabilities.as_ref(),
                "permissionModes",
                "permission_modes",
            )
            && !allowed.iter().any(|mode| mode == pm)
        {
            return Err(ApiError::conflict(
                "machine_capability_mismatch",
                format!("machine {machine_id} does not support permissionMode `{pm}`"),
            ));
        }
        if let Some(im) = req.interaction_mode.as_deref()
            && let Some(allowed) = crate::modes::machine_mode_allowlist(
                machine.capabilities.as_ref(),
                "interactionModes",
                "interaction_modes",
            )
            && !allowed.iter().any(|mode| mode == im)
        {
            return Err(ApiError::conflict(
                "machine_capability_mismatch",
                format!("machine {machine_id} does not support interactionMode `{im}`"),
            ));
        }
    }
    let command_id = resolve_command_id(&state, req.command_id.as_deref())?;
    let row = state
        .store
        .set_session_modes(
            &id,
            req.permission_mode.as_deref(),
            req.interaction_mode.as_deref(),
        )
        .await
        .map_err(ApiError::from_store)?;
    let event = hub_event(
        &id,
        &format!("mode:{command_id}"),
        BerryEventPayload::SessionModeChanged {
            mode: None,
            permission_mode: req.permission_mode.clone(),
            interaction_mode: req.interaction_mode.clone(),
        },
        Channel::State,
    );
    append_and_broadcast_event(&state, &id, event).await?;

    let mut dispatched = false;
    if let Ok((_, handle)) = runner_for_session(&state, &row).await {
        let params = SessionConfigCommandParams {
            command_id: command_id.clone(),
            session_id: id.clone(),
            permission_mode: req.permission_mode.clone(),
            interaction_mode: req.interaction_mode.clone(),
            model: None,
            reasoning_effort: None,
        };
        if let Ok(value) = serde_json::to_value(&params) {
            let frame = notification(methods::HUB_COMMAND_SESSION_CONFIG, value);
            match send_command_frame(&handle.tx, &frame).await {
                Ok(()) => {
                    dispatched = true;
                    record_command(&state, &command_id, &id, "session_mode").await;
                }
                Err(err) => {
                    tracing::warn!(error = %err, session_id = %id, "failed to route session mode to runner");
                }
            }
        }
    }
    let mode = SessionModeDto {
        mode: None,
        permission_mode: row.permission_mode.clone(),
        interaction_mode: row.interaction_mode.clone(),
    };
    Ok(Json(SetSessionModeResponse {
        session: crate::session_view::session_dto(&row, false),
        mode,
        dispatched,
        command_id,
    }))
}

/// `POST /api/v1/sessions/{id}/goal` body `GoalCommandRequest` (D-05) -> 200
/// `GoalCommandResponse`.
///
/// - `show` is local-only: appends `goal.command{action:"show",
///   executedLocally:true}`, returns the projected goal; no runner needed and
///   allowed during an active turn.
/// - `set` (objective required, <=4000 chars; optional `tokenBudget` >=0),
///   `pause`, `resume`, `clear` require **no active turn** (409 `turn_active`)
///   and an online runner (409 `runner_unavailable`). State conflicts are 409
///   `goal_conflict` / `goal_not_found`. On success the command is routed as
///   `hub.command.goal`, then the hub appends `goal.command{executedLocally:
///   false}` followed by the canonical `goal.updated` / `goal.cleared` event so
///   the projection reflects the transition immediately (a later provider
///   `goal.updated` from the runner remains authoritative).
async fn goal_command(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<GoalCommandRequest>, JsonRejection>,
) -> Result<Json<GoalCommandResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let command = req.command.trim().to_ascii_lowercase();
    if !matches!(
        command.as_str(),
        "set" | "show" | "clear" | "pause" | "resume"
    ) {
        return Err(ApiError::bad_request(
            "invalid_request",
            "command must be one of set, show, clear, pause, resume",
        ));
    }
    let objective = req
        .objective
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if command == "set" {
        let Some(obj) = objective.as_deref() else {
            return Err(ApiError::bad_request(
                "invalid_request",
                "objective is required for set",
            ));
        };
        if obj.chars().count() > MAX_GOAL_OBJECTIVE_CHARS {
            return Err(ApiError::bad_request(
                "invalid_request",
                format!("objective must be at most {MAX_GOAL_OBJECTIVE_CHARS} characters"),
            ));
        }
    }
    if let Some(budget) = req.token_budget
        && budget < 0
    {
        return Err(ApiError::bad_request(
            "invalid_request",
            "tokenBudget must be >= 0",
        ));
    }
    let command_id = resolve_command_id(&state, req.command_id.as_deref())?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;

    if command == "show" {
        let projection = state
            .store
            .get_session_state(&id)
            .await
            .map_err(ApiError::from_store)?
            .unwrap_or_default();
        let event = hub_event(
            &id,
            &format!("goal-show:{command_id}"),
            BerryEventPayload::GoalCommand {
                action: "show".to_string(),
                objective: None,
                executed_locally: Some(true),
            },
            Channel::Control,
        );
        let stored = append_and_broadcast_event(&state, &id, event).await?;
        return Ok(Json(GoalCommandResponse {
            command_id,
            command,
            state: "locally_executed".to_string(),
            goal: projection.goal,
            event_ids: vec![stored.event_id],
        }));
    }

    // Serialize the active-turn check + command dispatch + canonical event
    // append under the queue gate (same discipline as prompt dispatch).
    let _gate = state.queue_gate.lock().await;
    if crate::queue::active_turn(&state, &id).await.is_some() {
        return Err(ApiError::conflict(
            "turn_active",
            format!("session {id} has an active turn; finish or cancel it before `{command}`"),
        ));
    }
    let (_, handle) = runner_for_session(&state, &session).await?;
    let projection = state
        .store
        .get_session_state(&id)
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or_default();
    let current_goal = projection.goal.clone();
    let now = now_ms();
    let canonical_payload = match command.as_str() {
        "set" => {
            if let Some(goal) = &current_goal
                && matches!(goal.status, GoalStatus::Active | GoalStatus::Paused)
            {
                return Err(ApiError::conflict(
                    "goal_conflict",
                    "a goal is already active or paused; clear it before setting a new one",
                ));
            }
            let goal = GoalRecord {
                goal_id: state.gen_id("goal"),
                thread_id: None,
                turn_id: None,
                objective: objective.clone().unwrap_or_default(),
                status: GoalStatus::Active,
                origin: Some("synthesized".to_string()),
                confidence: None,
                token_budget: req.token_budget,
                tokens_used: Some(0),
                time_used_seconds: Some(0),
                iterations: Some(0),
                last_reason: None,
                checks: None,
                last_check: None,
                created_at: Some(now),
                updated_at: Some(now),
                ..Default::default()
            };
            BerryEventPayload::GoalUpdated { goal }
        }
        "pause" => {
            let Some(mut goal) = current_goal.clone() else {
                return Err(ApiError::conflict(
                    "goal_not_found",
                    "no current goal to pause",
                ));
            };
            if goal.status != GoalStatus::Active {
                return Err(ApiError::conflict(
                    "goal_conflict",
                    "only an active goal can be paused",
                ));
            }
            goal.status = GoalStatus::Paused;
            goal.updated_at = Some(now);
            BerryEventPayload::GoalUpdated { goal }
        }
        "resume" => {
            let Some(mut goal) = current_goal.clone() else {
                return Err(ApiError::conflict(
                    "goal_not_found",
                    "no current goal to resume",
                ));
            };
            if goal.status != GoalStatus::Paused {
                return Err(ApiError::conflict(
                    "goal_conflict",
                    "only a paused goal can be resumed",
                ));
            }
            goal.status = GoalStatus::Active;
            goal.updated_at = Some(now);
            BerryEventPayload::GoalUpdated { goal }
        }
        "clear" => {
            let Some(goal) = current_goal.clone() else {
                return Err(ApiError::conflict(
                    "goal_not_found",
                    "no current goal to clear",
                ));
            };
            BerryEventPayload::GoalCleared {
                goal_id: Some(goal.goal_id.clone()),
                reason: Some("user".to_string()),
            }
        }
        _ => unreachable!("command validated above"),
    };

    let params = GoalCommandParams {
        command_id: command_id.clone(),
        session_id: id.clone(),
        command: command.clone(),
        objective: if command == "set" {
            objective.clone()
        } else {
            None
        },
        token_budget: if command == "set" {
            req.token_budget
        } else {
            None
        },
    };
    let value = serde_json::to_value(&params)
        .map_err(|_| ApiError::internal("failed to serialize command params"))?;
    let frame = notification(methods::HUB_COMMAND_GOAL, value);
    send_command_frame(&handle.tx, &frame).await?;

    let command_event = hub_event(
        &id,
        &format!("goal-cmd:{command_id}"),
        BerryEventPayload::GoalCommand {
            action: command.clone(),
            objective: if command == "set" {
                objective.clone()
            } else {
                None
            },
            executed_locally: Some(false),
        },
        Channel::Control,
    );
    let stored_command = append_and_broadcast_event(&state, &id, command_event).await?;
    let mut event_ids = vec![stored_command.event_id];
    let canonical = hub_event(
        &id,
        &format!("goal-state:{command_id}"),
        canonical_payload,
        Channel::State,
    );
    let stored_canonical = append_and_broadcast_event(&state, &id, canonical).await?;
    event_ids.push(stored_canonical.event_id);
    let goal_after = state
        .store
        .get_session_state(&id)
        .await
        .map_err(ApiError::from_store)?
        .and_then(|projection| projection.goal);
    record_command(&state, &command_id, &id, "goal").await;
    Ok(Json(GoalCommandResponse {
        command_id,
        command,
        state: "dispatched".to_string(),
        goal: goal_after,
        event_ids,
    }))
}

/// `POST /api/v1/sessions/{id}/plan/approve` body `PlanResponseRequest`
/// (`{planId, decision:"approve"|"reject", feedback?, commandId?}`) -> 202
/// `PlanResponseResponse` (D-06).
///
/// Validates plan id (non-empty), decision (`approve`/`reject`), feedback
/// length; requires the session's projected plan to exist and match `planId`
/// (409 `stale_plan`), to be a proposed plan (kind `proposed_plan` or unset;
/// else 409 `plan_not_proposed`) and not already resolved (409 `plan_resolved`).
/// Routes `hub.command.plan_response` to the online runner (409
/// `runner_unavailable`) and appends+broadcasts
/// `plan.updated{status:"approved"|"rejected"}`.
async fn respond_plan(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    body: Result<Json<PlanResponseRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<PlanResponseResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let plan_id = req.plan_id.trim().to_string();
    if plan_id.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "planId must not be empty",
        ));
    }
    let decision = req.decision.trim().to_ascii_lowercase();
    if decision != "approve" && decision != "reject" {
        return Err(ApiError::bad_request(
            "invalid_request",
            "decision must be approve or reject",
        ));
    }
    let feedback = req
        .feedback
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(fb) = feedback.as_deref()
        && fb.chars().count() > MAX_PLAN_FEEDBACK_CHARS
    {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("feedback must be at most {MAX_PLAN_FEEDBACK_CHARS} characters"),
        ));
    }
    let command_id = resolve_command_id(&state, req.command_id.as_deref())?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let _gate = state.queue_gate.lock().await;
    let projection = state
        .store
        .get_session_state(&id)
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or_default();
    let Some(plan) = projection.plan.clone() else {
        return Err(ApiError::conflict(
            "stale_plan",
            "no current plan to respond to",
        ));
    };
    if plan.plan_id != plan_id {
        return Err(ApiError::conflict(
            "stale_plan",
            format!(
                "plan `{plan_id}` is not the current plan (`{}`)",
                plan.plan_id
            ),
        ));
    }
    if let Some(kind) = plan.kind.as_deref()
        && kind != "proposed_plan"
    {
        return Err(ApiError::conflict(
            "plan_not_proposed",
            format!("plan `{plan_id}` is a `{kind}` plan, not a proposed plan"),
        ));
    }
    if let Some(status) = plan.status.as_deref()
        && matches!(status, "approved" | "rejected")
    {
        return Err(ApiError::conflict(
            "plan_resolved",
            format!("plan `{plan_id}` was already {status}"),
        ));
    }
    let (_, handle) = runner_for_session(&state, &session).await?;
    let new_status = if decision == "approve" {
        "approved"
    } else {
        "rejected"
    };
    let mut updated_plan = plan;
    updated_plan.status = Some(new_status.to_string());
    let params = PlanResponseCommandParams {
        command_id: command_id.clone(),
        session_id: id.clone(),
        plan_id: plan_id.clone(),
        decision: decision.clone(),
        feedback: feedback.clone(),
    };
    let value = serde_json::to_value(&params)
        .map_err(|_| ApiError::internal("failed to serialize command params"))?;
    let frame = notification(methods::HUB_COMMAND_PLAN_RESPONSE, value);
    send_command_frame(&handle.tx, &frame).await?;
    let event = hub_event(
        &id,
        &format!("plan-response:{command_id}"),
        BerryEventPayload::PlanUpdated {
            plan: updated_plan.clone(),
        },
        Channel::State,
    );
    let stored = append_and_broadcast_event(&state, &id, event).await?;
    record_command(&state, &command_id, &id, "plan_response").await;
    Ok((
        StatusCode::ACCEPTED,
        Json(PlanResponseResponse {
            command_id,
            plan_id,
            decision,
            state: "dispatched".to_string(),
            plan: Some(updated_plan),
            event_ids: vec![stored.event_id],
        }),
    ))
}

/// The authoritative working directory for a session: its stored `cwd` when
/// non-blank, else `None` (runner falls back to its own configured cwd).
/// Client-supplied `cwd` on terminal.open / prompt is never used (H-01).
pub(crate) fn session_cwd(session: &SessionRow) -> Option<String> {
    session.cwd.clone().filter(|cwd| !cwd.trim().is_empty())
}

/// The reasoning effort a session stored, whichever metadata name its agent
/// flavor's picker writes: `modelReasoningEffort` (dsh/codex/opencode) or
/// `effort` (Claude and the other effort-field agents).
pub(crate) fn session_effort_from_metadata(metadata: Option<&Value>) -> Option<String> {
    ["modelReasoningEffort", "effort"]
        .iter()
        .find_map(|key| metadata.and_then(|m| m.get(*key)).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

/// What a runner needs to know about a session to run it as it is configured,
/// sent with every prompt: the agent, the model, the reasoning effort and the
/// modes as stored. A runner that connected after these were set would
/// otherwise learn none of them until a client changed one.
pub(crate) async fn prompt_session_info(
    state: &AppState,
    session: &SessionRow,
    command_id: &str,
) -> Result<PromptSession, ApiError> {
    let non_blank = |value: Option<&str>| {
        value
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let metadata = session.metadata.as_ref();
    let reasoning_effort = session
        .reasoning_effort
        .clone()
        .or_else(|| session_effort_from_metadata(metadata));
    let mut stated = PromptSession {
        agent: non_blank(session.agent.as_deref()),
        model: non_blank(session.model.as_deref()),
        permission_mode: non_blank(session.permission_mode.as_deref()),
        interaction_mode: non_blank(session.interaction_mode.as_deref()),
        reasoning_effort,
        model_launch: None,
        relay: None,
        native_session_id: None,
        history: None,
        bot: None,
        tools: None,
    };
    // A bot's home chat gets the bot's powers: its tools, and the token they
    // call the hub with (G-05).
    stated.bot = crate::bots::bot_launch(state, session).await?;
    // An ordinary session of an agent without a title of its own gets its
    // own tools, with a token that renames it and does nothing more (B-07).
    if stated.bot.is_none() {
        stated.tools = crate::session_tools::session_tools(state, session).await?;
    }
    // The agent's own session id the hub keeps for this session (H-08), as a
    // runner handed it up: stated so that the runner resumes it — whichever
    // runner of the machine this is — and need not bind it again.
    stated.native_session_id = non_blank(session.native_session_id.as_deref()).or_else(|| {
        non_blank(
            metadata
                .and_then(|metadata| {
                    metadata.get(berry_protocol::native_session_metadata_key(
                        session.agent.as_deref().unwrap_or_default(),
                    ))
                })
                .and_then(Value::as_str),
        )
    });
    // The conversation kept for an agent that begins a native session of its
    // own here (a fork, a rewind back to a message); one that resumes its own
    // session knows it already.
    if stated.native_session_id.is_none() {
        stated.history = crate::session_ops::kept_history(session.metadata.as_ref());
    }
    // How the agent reaches the session's model this turn (the catalog's
    // plan), and the session's grant for the gateways the plan reaches
    // through the hub. A plan that needs the relay and cannot have a token
    // refuses the prompt here, with the reason, rather than starting a turn
    // whose first model call would fail.
    match state
        .model_catalog
        .session_launch(session, Some(command_id))
        .await
    {
        Ok(Some((launch, relay))) => {
            stated.model_launch = Some(launch);
            stated.relay = relay;
        }
        Ok(None) => {}
        Err(err) => {
            tracing::warn!(session_id = %session.id, error = %err, "the session's model cannot be reached");
            return Err(ApiError::conflict(
                "model_relay_unavailable",
                err.to_string(),
            ));
        }
    }
    Ok(stated)
}

/// Resolve the online runner connection that owns `session` (M-03).
///
/// Requires `session.machine_id` to be present, a live runner connection for
/// that machine, and the connection's `runner.hello` namespace to equal the
/// session's namespace. Each failure maps to the same 409
/// `runner_unavailable` (no namespace leak). A connected runner that offered
/// a list of agents not containing the session's agent answers 409
/// `agent_unsupported` instead.
pub(crate) async fn runner_for_session(
    state: &AppState,
    session: &SessionRow,
) -> Result<(String, RunnerHandle), ApiError> {
    let machine_id = session
        .machine_id
        .clone()
        .filter(|m| !m.trim().is_empty())
        .ok_or_else(|| {
            ApiError::conflict("runner_unavailable", "session has no machine assigned")
        })?;
    // A runner becomes visible as online in the machines table slightly before
    // its routing handle is inserted (hello sends the welcome response first so
    // queued commands cannot overtake it). Wait briefly for that handle so a
    // client that just observed online=true does not race into a spurious 409.
    let mut handle = None;
    for _ in 0..25 {
        {
            let guard = state.runners.read().await;
            handle = guard.get(&machine_id).cloned();
        }
        if handle.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let Some(handle) = handle else {
        return Err(ApiError::conflict(
            "runner_unavailable",
            format!("no online runner for machine {machine_id}"),
        ));
    };
    if handle.namespace != session.namespace {
        tracing::warn!(
            session_id = %session.id,
            machine_id = %machine_id,
            session_namespace = %session.namespace,
            runner_namespace = %handle.namespace,
            "runner namespace does not match session namespace; refusing to route"
        );
        return Err(ApiError::conflict(
            "runner_unavailable",
            format!("no online runner for machine {machine_id}"),
        ));
    }
    // The runner has to be able to run this session's agent; one that offered
    // a list of agents runs only those. Checked after the namespace, so a
    // runner of another namespace learns nothing about the session.
    if !handle.supports_agent(session.agent.as_deref()) {
        return Err(ApiError::conflict(
            "agent_unsupported",
            format!(
                "the runner on machine {machine_id} does not offer agent {}",
                session.agent.as_deref().unwrap_or_default()
            ),
        ));
    }
    Ok((machine_id, handle))
}

/// Find the sender for the online runner that owns `session.machine_id`
/// (validated for machine ownership + namespace match, see
/// [`runner_for_session`]).
pub(crate) async fn runner_sender_for_session(
    state: &AppState,
    session: &SessionRow,
) -> Result<mpsc::Sender<String>, ApiError> {
    runner_for_session(state, session)
        .await
        .map(|(_, handle)| handle.tx)
}

pub(crate) async fn record_command(
    state: &AppState,
    command_id: &str,
    session_id: &str,
    kind: &str,
) {
    {
        let mut guard = state.commands.write().await;
        guard.insert(
            command_id.to_string(),
            CommandMeta {
                session_id: Some(session_id.to_string()),
                kind: kind.to_string(),
            },
        );
    }
    let now = now_ms();
    let res = sqlx::query(
        "INSERT INTO commands (command_id, session_id, kind, state, error, created_at, updated_at) \
         VALUES (?, ?, ?, 'dispatched', NULL, ?, ?) \
         ON DUPLICATE KEY UPDATE state = VALUES(state), updated_at = VALUES(updated_at)",
    )
    .bind(command_id)
    .bind(session_id)
    .bind(kind)
    .bind(now)
    .bind(now)
    .execute(state.store.pool())
    .await;
    if let Err(err) = res {
        tracing::warn!(error = %err, command_id = %command_id, "failed to record command");
    }
}

pub(crate) async fn send_command_frame(
    runner: &mpsc::Sender<String>,
    frame: &Value,
) -> Result<(), ApiError> {
    let text = serde_json::to_string(frame).map_err(|err| {
        tracing::error!(error = %err, "failed to serialize command frame");
        ApiError::internal("failed to serialize command")
    })?;
    match runner.try_send(text) {
        Ok(()) => Ok(()),
        Err(mpsc::error::TrySendError::Full(_)) | Err(mpsc::error::TrySendError::Closed(_)) => {
            Err(ApiError::conflict(
                "runner_unavailable",
                "runner connection is not accepting commands",
            ))
        }
    }
}

/// Core prompt dispatch shared by REST and the optional `client.prompt` WS
/// method.
///
/// Without an active turn this keeps the original immediate dispatch path:
/// send `hub.command.prompt`, project the user message (`delivery_state =
/// "dispatched"`), record the command and answer `state: "dispatched"` (no
/// new hub event). When the session has an active turn the prompt is queued
/// instead: project the user message as `queued`, append+broadcast
/// `prompt.queued`, and answer `state: "queued"`; the queue head dispatches
/// after the active turn ends. It is queued the same way when there is no
/// runner to take it — the machine is away, or its runner came back and has
/// not said yet that its offline spool is drained, so the hub has not heard
/// what became of what it handed out before.
pub async fn dispatch_prompt(
    state: &AppState,
    caller: &Caller,
    session_id: &str,
    prompt: &str,
    command_id: Option<&str>,
    client_message_id: Option<&str>,
    attachments: &[AttachmentRef],
) -> Result<CommandResponse, ApiError> {
    dispatch_prompt_in(
        state,
        caller,
        session_id,
        prompt,
        command_id,
        client_message_id,
        attachments,
        false,
    )
    .await
}

/// A prompt the hub itself sends again, knowing an agent took it already:
/// the turn a `resume` upgrade cut ([`crate::runner_builds::resume_after_upgrade`]).
/// It does not wait for the runner to say its spool is drained — the hub is
/// not waiting to hear what became of this one, it has decided it runs
/// again — and nothing else differs from [`dispatch_prompt`]. (Made to
/// wait, it went into the queue, where a prompt an agent took already is
/// not handed out again: seven cut turns were not resumed on 2026-12-29.)
pub async fn dispatch_prompt_again(
    state: &AppState,
    session_id: &str,
    prompt: &str,
    client_message_id: Option<&str>,
    attachments: &[AttachmentRef],
) -> Result<CommandResponse, ApiError> {
    dispatch_prompt_in(
        state,
        &Caller::Admin,
        session_id,
        prompt,
        None,
        client_message_id,
        attachments,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_prompt_in(
    state: &AppState,
    caller: &Caller,
    session_id: &str,
    prompt: &str,
    command_id: Option<&str>,
    client_message_id: Option<&str>,
    attachments: &[AttachmentRef],
    again: bool,
) -> Result<CommandResponse, ApiError> {
    // L-08: field-level limits (256 KiB prompt bytes / 64-char clientMessageId).
    validate_prompt_fields(prompt, client_message_id)?;
    let session = fetch_session_for_caller(state, caller, session_id).await?;
    // F-05: validate attachment refs (same namespace, same/unbound session,
    // count/total-bytes caps); unbound files are bound to this session and the
    // refs are enriched with authoritative filename/mime/size.
    let resolved_attachments = crate::files::resolve_attachments(
        state,
        &session,
        attachments,
        state.config.max_attachments_per_prompt,
    )
    .await?;
    // H-01: the prompt working directory is always the session's configured
    // `cwd`; any client-supplied `cwd` is ignored.
    let cwd = session_cwd(&session);
    // Serialize the active-check + dispatch/enqueue transition.
    let gate = state.queue_gate.lock().await;
    // A session whose machine has no runner connected right now still
    // accepts the prompt: it goes into the durable queue and the dispatcher
    // hands it over on the machine's next hello, instead of refusing it with
    // 409 and losing what the person wrote. A namespace or agent mismatch
    // stays a 409 even when the runner is gone? — those can only be judged
    // against a live runner, so a truly absent machine takes the queue; an
    // online runner that does not serve this session still refuses.
    let machine_id = session
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());
    let machine_online = match machine_id {
        Some(machine_id) => state.runners.read().await.contains_key(machine_id),
        None => false,
    };
    let online_runner = if machine_id.is_some() && !machine_online {
        // Offline: durable queue, handed over on the machine's next hello.
        None
    } else {
        // Online (or no machine): namespace and agent checks still apply and
        // a mismatch stays 409 runner_unavailable / agent_unsupported.
        Some(runner_for_session(state, &session).await?.1)
    };
    // A runner that came back but has not said yet that its offline spool
    // is drained takes no prompt now either: what it did while apart is still
    // on its way, and a prompt is handed out only once the hub has heard it.
    // This one goes out after that, in its turn
    // (`queue::dispatch_machine_queues_locked`).
    let ready = online_runner.as_ref().is_some_and(|runner| {
        again
            || (!state.is_replaying_spool(runner.conn_id)
                && !session
                    .machine_id
                    .as_deref()
                    .is_some_and(|m| state.is_machine_draining(m)))
    });

    let response = if !ready || crate::queue::active_turn(state, session_id).await.is_some() {
        crate::queue::enqueue_prompt_locked(
            state,
            &session,
            prompt,
            command_id,
            client_message_id,
            cwd.as_deref(),
            &resolved_attachments,
        )
        .await?
    } else {
        let runner = online_runner.expect("a runner that takes prompts was checked above");
        let command_id = match command_id {
            Some(id) if !id.trim().is_empty() => id.to_string(),
            _ => state.gen_id("cmd"),
        };
        let (turn_number, turn_id) = next_turn_identity(state, session_id).await;
        let params = PromptCommandParams {
            command_id: command_id.clone(),
            session_id: session_id.to_string(),
            prompt: prompt.to_string(),
            client_message_id: client_message_id.map(str::to_string),
            cwd,
            attachments: crate::files::with_download_grants(&state, &resolved_attachments),
            session: Some(prompt_session_info(state, &session, &command_id).await?),
            turn_number: Some(turn_number),
            turn_id: Some(turn_id.clone()),
        };
        let params_value = serde_json::to_value(&params)
            .map_err(|_| ApiError::internal("failed to serialize command params"))?;
        let frame = notification(methods::HUB_COMMAND_PROMPT, params_value);
        let now = now_ms();
        let msg_id = match client_message_id {
            Some(cid) if !cid.trim().is_empty() => cid.to_string(),
            _ => state.gen_id("msg"),
        };
        // Remembered past the placeholder: should its connection go and the
        // prompt come back as never accepted, the turn's `turn.started` —
        // heard later, in a replay — still says which prompt it runs.
        state.note_handed_out(session_id, &turn_id, &msg_id);
        // Install the active placeholder before sending so a fast `turn.started`
        // updates it (and notes that the agent took `msg_id`) and a second
        // prompt queues behind it.
        {
            let mut guard = state.active_turns.write().await;
            guard.insert(
                session_id.to_string(),
                ActiveTurn {
                    // The hub assigned the turn's identity: it is known
                    // before the runner's first event, and the runner will
                    // echo it on `turn.started` / `turn.ended`.
                    turn_id: Some(turn_id),
                    started_at_ms: now,
                    command_id: Some(command_id.clone()),
                    prompt_message_id: Some(msg_id.clone()),
                    started: false,
                    conn_id: Some(runner.conn_id),
                },
            );
        }
        // The session row holds the live turn (migration 0022): a hub that
        // starts again sees it busy before any runner hello.
        crate::queue::sync_active_turn(&state, session_id).await;
        // Project the user message BEFORE handing the prompt to the runner:
        // `insert_message_next_seq` assigns the session's next monotonic seq,
        // and committing the row first guarantees a fast response's assistant
        // `message.settled` can never receive a smaller seq than its prompt.
        let local_id = client_message_id
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string);
        let message = NewMessage {
            id: msg_id.clone(),
            session_id: session_id.to_string(),
            // Ignored by `insert_message_next_seq` (seq is allocated inside the
            // store transaction under the session row lock).
            seq: 0,
            local_id,
            role: Some("user".to_string()),
            content: crate::files::user_message_content(prompt, &resolved_attachments),
            created_at: now,
        };
        let projected = match state.store.insert_message_next_seq(message).await {
            Ok(_seq) => {
                let dispatched_state =
                    if crate::queue::runner_awaits_prompt_receipt(state, &session).await {
                        "sent"
                    } else {
                        "dispatched"
                    };
                if let Err(err) = state
                    .store
                    .set_message_delivery_state(session_id, &msg_id, dispatched_state)
                    .await
                {
                    tracing::warn!(error = %err, session_id = %session_id, "failed to mark dispatched message state");
                }
                true
            }
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "failed to project user message");
                false
            }
        };
        if let Err(err) = send_command_frame(&runner.tx, &frame).await {
            {
                let mut guard = state.active_turns.write().await;
                let ours = guard
                    .get(session_id)
                    .map(|a| !a.started && a.command_id.as_deref() == Some(command_id.as_str()))
                    .unwrap_or(false);
                if ours {
                    guard.remove(session_id);
                }
            }
            crate::queue::sync_active_turn(&state, session_id).await;
            // Roll back the projection so a rejected prompt leaves no message
            // row behind (matching the pre-projection failure behavior).
            if projected
                && let Err(clean_err) = state
                    .store
                    .remove_projected_message(session_id, &msg_id)
                    .await
            {
                tracing::warn!(error = %clean_err, session_id = %session_id, "failed to roll back user message projection");
            }
            return Err(err);
        }

        record_command(state, &command_id, session_id, "prompt").await;
        crate::list_changes::note(state, &session.namespace, session_id, "turn").await;
        CommandResponse {
            command_id,
            state: "dispatched".to_string(),
            error: None,
        }
    };
    drop(gate);
    // B-07: best-effort automatic title from the first accepted prompt.
    maybe_auto_title(state, &session, prompt).await;
    Ok(response)
}

/// Core cancel dispatch shared by REST and the optional `client.cancel` WS
/// method.
pub async fn dispatch_cancel(
    state: &AppState,
    caller: &Caller,
    session_id: &str,
    command_id: Option<&str>,
    reason: Option<&str>,
) -> Result<CommandResponse, ApiError> {
    let session = fetch_session_for_caller(state, caller, session_id).await?;
    let command_id = match command_id {
        Some(id) if !id.trim().is_empty() => id.to_string(),
        _ => state.gen_id("cmd"),
    };
    // Machine present but no runner connected: nobody can take a cancel
    // frame, so the hub ends the active turn itself (user stop) and settles
    // the command row. A namespace/agent mismatch still refuses.
    let machine_id = session
        .machine_id
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty());
    if let Some(machine_id) = machine_id {
        let online = state.runners.read().await.contains_key(machine_id);
        if !online {
            let had_active = crate::queue::active_turn(state, session_id).await.is_some();
            crate::queue::note_client_stopped_active_turn(state, session_id).await;
            crate::queue::cancel_active_turn_offline(state, session_id).await;
            if !had_active {
                let _ = crate::queue::cancel_all_queued_prompts(state, &session).await;
            }
            record_command(state, &command_id, session_id, "cancel").await;
            crate::queue::finish_command_locally(state, &command_id, "applied", None).await;
            crate::list_changes::note(state, &session.namespace, session_id, "turn").await;
            return Ok(CommandResponse {
                command_id,
                state: "dispatched".to_string(),
                error: None,
            });
        }
    }
    let active_turn_id = crate::queue::active_turn(state, session_id)
        .await
        .and_then(|turn| turn.turn_id);
    // When no turn is running, a session-level cancel clears any queued prompts
    // waiting to be dispatched (e.g. during reconnect spool replay or pause).
    if active_turn_id.is_none() {
        let cancelled = crate::queue::cancel_all_queued_prompts(state, &session).await?;
        if cancelled > 0 {
            record_command(state, &command_id, session_id, "cancel").await;
            crate::queue::finish_command_locally(state, &command_id, "applied", None).await;
            crate::list_changes::note(state, &session.namespace, session_id, "turn").await;
            return Ok(CommandResponse {
                command_id,
                state: "dispatched".to_string(),
                error: None,
            });
        }
    }
    let runner = runner_sender_for_session(state, &session).await?;
    let params = CancelCommandParams {
        command_id: command_id.clone(),
        session_id: session_id.to_string(),
        reason: reason.map(str::to_string),
        turn_id: active_turn_id,
    };
    let params_value = serde_json::to_value(&params)
        .map_err(|_| ApiError::internal("failed to serialize command params"))?;
    let frame = notification(methods::HUB_COMMAND_CANCEL, params_value);
    // Before the frame: the runner's `turn.ended` may follow it at once, and
    // the ending of a turn the client asked to stop is not told of.
    crate::queue::note_client_stopped_active_turn(state, session_id).await;
    if let Err(err) = send_command_frame(&runner, &frame).await {
        // Not sent: the turn was not stopped by anyone, and its ending is
        // told of like any other.
        crate::queue::forget_client_stopped_turn(state, session_id);
        return Err(err);
    }

    record_command(state, &command_id, session_id, "cancel").await;
    Ok(CommandResponse {
        command_id,
        state: "dispatched".to_string(),
        error: None,
    })
}

/// Core permission-decision dispatch shared by REST (and any future WS
/// method). Forwards `hub.command.respond_permission` to the online runner
/// that owns `session.machine_id`.
pub async fn dispatch_respond_permission(
    state: &AppState,
    caller: &Caller,
    session_id: &str,
    request_id: &str,
    command_id: Option<&str>,
    option_id: Option<String>,
    payload: Option<Value>,
) -> Result<CommandResponse, ApiError> {
    validate_json_payload_size("payload", payload.as_ref(), MAX_PERMISSION_PAYLOAD_BYTES)?;
    let session = fetch_session_for_caller(state, caller, session_id).await?;
    let runner = runner_sender_for_session(state, &session).await?;
    let command_id = match command_id {
        Some(id) if !id.trim().is_empty() => id.to_string(),
        _ => state.gen_id("cmd"),
    };
    let params = RespondPermissionParams {
        command_id: command_id.clone(),
        session_id: session_id.to_string(),
        request_id: request_id.to_string(),
        option_id,
        payload,
    };
    let params_value = serde_json::to_value(&params)
        .map_err(|_| ApiError::internal("failed to serialize command params"))?;
    let frame = notification(methods::HUB_COMMAND_RESPOND_PERMISSION, params_value);
    send_command_frame(&runner, &frame).await?;
    Ok(CommandResponse {
        command_id,
        state: "dispatched".to_string(),
        error: None,
    })
}

/// Core question-answer dispatch: validates the caller + session (namespace
/// scoped), then forwards `hub.command.respond_question` to the online runner
/// that owns `session.machine_id`.
pub async fn dispatch_respond_question(
    state: &AppState,
    caller: &Caller,
    session_id: &str,
    request_id: &str,
    command_id: Option<&str>,
    answers: Option<Value>,
) -> Result<CommandResponse, ApiError> {
    if request_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request_id",
            "requestId must not be empty",
        ));
    }
    validate_json_payload_size("answers", answers.as_ref(), MAX_QUESTION_ANSWERS_BYTES)?;
    let session = fetch_session_for_caller(state, caller, session_id).await?;
    let runner = runner_sender_for_session(state, &session).await?;
    let command_id = match command_id {
        Some(id) if !id.trim().is_empty() => id.to_string(),
        _ => state.gen_id("cmd"),
    };
    let params = RespondQuestionParams {
        command_id: command_id.clone(),
        session_id: session_id.to_string(),
        request_id: request_id.to_string(),
        answers,
    };
    let params_value = serde_json::to_value(&params)
        .map_err(|_| ApiError::internal("failed to serialize command params"))?;
    let frame = notification(methods::HUB_COMMAND_RESPOND_QUESTION, params_value);
    send_command_frame(&runner, &frame).await?;
    Ok(CommandResponse {
        command_id,
        state: "dispatched".to_string(),
        error: None,
    })
}

// ---------------------------------------------------------------------------
// SSE event stream + snapshot (M2)
// ---------------------------------------------------------------------------

/// Parse the replay cursor for SSE from `?after=epoch:seq`, falling back to
/// the `Last-Event-ID` header. A malformed cursor is a JSON 400.
fn parse_sse_after(
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Option<EventCursor>, ApiError> {
    let raw = query
        .get("after")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("last-event-id")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    match raw {
        Some(raw) => EventCursor::parse(raw)
            .map(Some)
            .ok_or_else(|| ApiError::bad_request("invalid_cursor", "after must be epoch:seq")),
        None => Ok(None),
    }
}

/// `GET /api/v1/sessions/{id}/events/stream?after=epoch:seq&token=`
///
/// Server-Sent Events mirror of the WS `client.subscribe` flow (same cursor
/// semantics, same bounded replay):
///
/// - `event: berry-event` / `data: <BerryEvent JSON>` per event — replay pages
///   first, then live broadcasts from the hub subscription;
/// - `event: snapshot-required` / `data: {"sessionId","reason"}` when the
///   cursor is stale, replay exceeds the page cap, or the subscriber lags —
///   this always ends the stream (client then pulls `/snapshot`);
/// - `: ping` comment every 15s as a keep-alive.
///
/// Auth: `Authorization: Bearer <client token>` or `?token=<client token>`.
/// Unknown sessions return JSON 404, malformed `after` returns JSON 400.
async fn stream_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<impl IntoResponse, ApiError> {
    let caller = require_client_or_query(&state, &headers, &query).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let after = parse_sse_after(&headers, &query)?;

    let shutdown = state.shutdown.subscribe();
    let already_shutting_down = *shutdown.borrow();
    let (tx, rx) = mpsc::channel::<Event>(CONNECTION_BUFFER);
    tokio::spawn(run_sse_connection(state, session.id, after, tx));

    // A graceful hub shutdown ends the stream cleanly instead of leaving the
    // browser's SSE connection cut; its reconnect then finds the new process.
    let stream = futures_util::stream::unfold(
        (rx, shutdown, already_shutting_down),
        |(mut rx, mut shutdown, already_shutting_down)| async move {
            if already_shutting_down {
                return None;
            }
            tokio::select! {
                biased;
                _ = shutdown.changed() => None,
                item = rx.recv() => item
                    .map(|event| (Ok::<Event, Infallible>(event), (rx, shutdown, false))),
            }
        },
    );
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(SSE_KEEPALIVE_INTERVAL)
            .text("ping"),
    ))
}

/// What one SSE replay-to-caught-up pass ended with.
enum SseReplay {
    CaughtUp(Option<EventCursor>),
    SnapshotRequired(String),
    Failed,
}

/// Send the session's events after `after` (exclusive), page by page, as
/// `berry-event` SSE events. Used before registering the live subscription
/// and, once it is registered, to catch up whatever was appended in between.
async fn sse_replay_events(
    state: &AppState,
    session_id: &str,
    after: Option<EventCursor>,
    tx: &mpsc::Sender<Event>,
) -> SseReplay {
    let mut cursor = after;
    let mut pages = 0usize;
    loop {
        let page = match state
            .store
            .list_events(session_id, cursor, SSE_REPLAY_PAGE_LIMIT)
            .await
        {
            Ok(page) => page,
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "SSE replay failed");
                return SseReplay::SnapshotRequired("store_error".to_string());
            }
        };
        if page.kind == EventBatchKind::SnapshotRequired {
            return SseReplay::SnapshotRequired(
                page.reason
                    .unwrap_or_else(|| "snapshot_required".to_string()),
            );
        }
        for event in &page.events {
            let ev = match event_to_sse(event) {
                Ok(ev) => ev,
                Err(err) => {
                    tracing::warn!(error = %err, session_id = %session_id, "failed to encode SSE event");
                    continue;
                }
            };
            if tx.send(ev).await.is_err() {
                return SseReplay::Failed;
            }
        }
        if let Some(next) = page.next_cursor {
            cursor = Some(next);
        }
        if !page.has_more {
            return SseReplay::CaughtUp(cursor);
        }
        pages += 1;
        if pages >= SSE_REPLAY_MAX_PAGES {
            return SseReplay::SnapshotRequired("replay_limit_exceeded".to_string());
        }
    }
}

/// Per-SSE-connection driver: replay -> subscribe -> catch up -> forward live frames.
/// Cleans up its subscription when the client disconnects (receiver dropped).
async fn run_sse_connection(
    state: AppState,
    session_id: String,
    after: Option<EventCursor>,
    tx: mpsc::Sender<Event>,
) {
    // 1. Replay from `after` page by page (identical bounds to WS replay).
    let mut cursor = match sse_replay_events(&state, &session_id, after, &tx).await {
        SseReplay::CaughtUp(cursor) => cursor,
        SseReplay::SnapshotRequired(reason) => {
            let _ = send_snapshot_required(&tx, &session_id, &reason).await;
            return;
        }
        SseReplay::Failed => return,
    };

    // 2. Register the live subscription in the shared subscriber table. The
    //    event queue carries WS-shaped `hub.event` notifications (reusing
    //    `broadcast_event`); the control queue carries lag notifications.
    let sub_id = state.next_sub_id();
    let (sub_tx, mut sub_rx) = mpsc::channel::<String>(SUBSCRIBER_BUFFER);
    let (ctrl_tx, mut ctrl_rx) = mpsc::channel::<String>(SSE_CONTROL_BUFFER);
    {
        let mut guard = state.subscribers.write().await;
        guard.entry(session_id.clone()).or_default().insert(
            sub_id,
            Subscriber {
                tx: sub_tx,
                conn_tx: ctrl_tx,
            },
        );
    }

    // 2b. Catch up events appended between the last replay page and the
    //     subscription registration: they were neither replayed nor broadcast
    //     to this subscriber. Frames the live queue already holds for them are
    //     dropped by the cursor floor below.
    match sse_replay_events(&state, &session_id, cursor, &tx).await {
        SseReplay::CaughtUp(next) => cursor = next,
        SseReplay::SnapshotRequired(reason) => {
            remove_subscription(&state, &session_id, sub_id).await;
            let _ = send_snapshot_required(&tx, &session_id, &reason).await;
            return;
        }
        SseReplay::Failed => {
            remove_subscription(&state, &session_id, sub_id).await;
            return;
        }
    }
    let mut floor: Option<(i64, i64)> = cursor.map(|c| (c.epoch, c.seq));

    // 3. Forward live frames until the client goes away or a lag notification
    //    ends the stream.
    let closed = tx.clone();
    loop {
        tokio::select! {
            _ = closed.closed() => break,
            msg = sub_rx.recv() => match msg {
                Some(frame) => {
                    let duplicate = match hub_event_position(&frame) {
                        Some((epoch, seq)) => {
                            let drop = floor.is_some_and(|(fe, fs)| {
                                epoch < fe || (epoch == fe && seq <= fs)
                            });
                            if !drop {
                                floor = Some((epoch, seq));
                            }
                            drop
                        }
                        None => false,
                    };
                    if !duplicate {
                        match ws_frame_to_sse(&frame) {
                            Some(ev) => {
                                if tx.send(ev).await.is_err() {
                                    break;
                                }
                            }
                            None => tracing::debug!(session_id = %session_id, "SSE dropped unrecognized hub frame"),
                        }
                    }
                }
                None => break,
            },
            ctrl = ctrl_rx.recv() => {
                if let Some(frame) = ctrl
                    && let Some(ev) = ws_frame_to_sse(&frame)
                {
                    let _ = tx.send(ev).await;
                }
                // `hub.snapshot-required` (subscriber lagged): send it, then
                // end the stream so the client re-snapshots.
                break;
            }
        }
    }

    remove_subscription(&state, &session_id, sub_id).await;
}

fn event_to_sse(event: &BerryEvent) -> Result<Event, serde_json::Error> {
    Ok(Event::default()
        .event("berry-event")
        .data(serde_json::to_string(event)?))
}

async fn send_snapshot_required(tx: &mpsc::Sender<Event>, session_id: &str, reason: &str) -> bool {
    let payload = serde_json::to_string(&HubSnapshotRequired {
        session_id: session_id.to_string(),
        reason: reason.to_string(),
    })
    .unwrap_or_else(|_| json!({"sessionId": session_id, "reason": reason}).to_string());
    tx.send(Event::default().event("snapshot-required").data(payload))
        .await
        .is_ok()
}

/// Translate a broadcast WS notification frame (`hub.event` /
/// `hub.snapshot-required`) into its SSE equivalent.
fn ws_frame_to_sse(text: &str) -> Option<Event> {
    let frame: Value = serde_json::from_str(text).ok()?;
    let method = frame.get("method")?.as_str()?;
    let params = frame.get("params")?;
    match method {
        methods::HUB_EVENT => {
            let data = serde_json::to_string(params.get("event")?).ok()?;
            Some(Event::default().event("berry-event").data(data))
        }
        methods::HUB_SNAPSHOT_REQUIRED => {
            let data = serde_json::to_string(params).ok()?;
            Some(Event::default().event("snapshot-required").data(data))
        }
        _ => None,
    }
}

/// `GET /api/v1/sessions/{id}/snapshot?limit=200`
///
/// Response: `{"session": SessionDto, "cursor": {epoch, seq}, "recentEvents":
/// [BerryEvent...], "state": SessionStateProjection}` — `recentEvents` are the
/// last `limit` events (1..=500, default 200) of the session's current epoch in
/// ascending `seq` order, `cursor` is the position to resume streaming after
/// them, and `state` is the persisted `session_state` projection (goal / plan /
/// workflows / background / subagents / pendingPermissions / questions / usage
/// / modes / errors / notices / compactions / ...). `cursor` is always
/// present; a session with no events yields `recentEvents: []`,
/// `cursor: {epoch, seq: 0}` and an empty state with the session's modes.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotResponse {
    session: SessionDto,
    cursor: EventCursor,
    recent_events: Vec<BerryEvent>,
    /// Streams in flight right now, with their whole text so far: the
    /// recent-events window may start in the middle of a long stream.
    active_streams: Vec<ActiveStreamDto>,
    state: SessionStateProjection,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ActiveStreamDto {
    stream_id: String,
    kind: StreamKind,
    text: String,
    offset: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn_id: Option<String>,
    seq: i64,
}

async fn get_snapshot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<SnapshotResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    // The snapshot's session is the caller's decorated DTO: read state with
    // its authoritative version, manual unread, availability, active turn and
    // tasks. Sending the bare row made the browser rebuild those fields from
    // epoch/seq and lose the caller's state.
    let session_dto = decorate_session_dto_for_caller(&state, &caller, &session).await?;
    let light = query
        .get("light")
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"));
    let (recent_events, cursor) = if light {
        // Wave 2 light `/snapshot` (< 50 KB): skip historical event tail;
        // clients load transcript pages independently via `/timeline`.
        (
            Vec::new(),
            EventCursor::new(session.epoch, session.last_seq),
        )
    } else {
        let limit = parse_limit(&query, 200);
        let start_seq = (session.last_seq - limit).max(0);
        let page = state
            .store
            .list_events(&id, Some(EventCursor::new(session.epoch, start_seq)), limit)
            .await
            .map_err(ApiError::from_store)?;
        if page.kind == EventBatchKind::SnapshotRequired {
            (Vec::new(), EventCursor::new(session.epoch, 0))
        } else {
            let cursor = page
                .events
                .last()
                .and_then(|event| match (event.epoch, event.seq) {
                    (Some(epoch), Some(seq)) => Some(EventCursor::new(epoch, seq)),
                    _ => None,
                })
                .unwrap_or_else(|| EventCursor::new(session.epoch, start_seq));
            (page.events, cursor)
        }
    };
    let mut projection = state
        .store
        .get_session_state(&id)
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or_default();
    if light {
        // Keep only non-terminal in-flight state & recent tail summaries in
        // the light state header (< 50 KB budget); completed historical tools,
        // background jobs, and per-round usage live in `/timeline` and `/usage`.
        projection.tools.retain(|tool| !tool.status.is_terminal());
        projection.background.retain(|bg| {
            !matches!(
                bg.status.as_str(),
                "completed" | "failed" | "cancelled" | "lost" | "finished"
            )
        });
        const LIGHT_TAIL_KEEP: usize = 5;
        if projection.usage_round_summaries.len() > LIGHT_TAIL_KEEP {
            let drop_n = projection.usage_round_summaries.len() - LIGHT_TAIL_KEEP;
            projection.usage_round_summaries.drain(..drop_n);
        }
        if projection.turns.len() > LIGHT_TAIL_KEEP {
            let drop_n = projection.turns.len() - LIGHT_TAIL_KEEP;
            projection.turns.drain(..drop_n);
        }
    }
    {
        let mode = projection.mode.get_or_insert_default();
        if session.permission_mode.is_some() {
            mode.permission_mode = session.permission_mode.clone();
        }
        if session.interaction_mode.is_some() {
            mode.interaction_mode = session.interaction_mode.clone();
        }
    }
    let active_streams: Vec<ActiveStreamDto> = state
        .store
        .active_streams(&id, session.epoch)
        .await
        .map_err(ApiError::from_store)?
        .into_iter()
        .map(|stream| ActiveStreamDto {
            stream_id: stream.stream_id,
            kind: stream.kind,
            text: stream.text,
            offset: stream.offset,
            turn_id: stream.turn_id,
            seq: stream.seq,
        })
        .collect();
    Ok(Json(SnapshotResponse {
        session: session_dto,
        cursor,
        recent_events,
        active_streams,
        state: projection,
    }))
}

// ---------------------------------------------------------------------------
// Machines (runner registry)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MachineDto {
    id: String,
    namespace: String,
    name: Option<String>,
    runner_version: Option<String>,
    capabilities: Option<Value>,
    online_state: String,
    last_seen_at: Option<i64>,
    created_at: i64,
    updated_at: i64,
    /// The build the connected runner said it is on (`buildSha256` of its
    /// hello, resolved against `runner-builds`): what tells a fleet's state
    /// apart from the semver, which every build shares. Absent when the
    /// runner is away, named no hash, or runs a build the hub keeps no longer.
    #[serde(skip_serializing_if = "Option::is_none")]
    runner_build: Option<MachineBuildDto>,
}

/// One row of `runner-builds` as a machine shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MachineBuildDto {
    id: String,
    platform: String,
    version: String,
    sha256: String,
}

impl From<RunnerBuildRow> for MachineBuildDto {
    fn from(row: RunnerBuildRow) -> Self {
        Self {
            id: row.id,
            platform: row.platform,
            version: row.version,
            sha256: row.sha256,
        }
    }
}

impl From<MachineRow> for MachineDto {
    fn from(row: MachineRow) -> Self {
        Self {
            id: row.id,
            namespace: row.namespace,
            name: row.name,
            runner_version: row.runner_version,
            capabilities: row.capabilities,
            online_state: row.online_state,
            last_seen_at: row.last_seen_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
            runner_build: None,
        }
    }
}

/// Say beside each machine what its connected runner said it runs.
async fn with_runner_builds(state: &AppState, machines: Vec<MachineDto>) -> Vec<MachineDto> {
    let builds = crate::runner_builds::builds_of_connected(state).await;
    machines
        .into_iter()
        .map(|mut machine| {
            machine.runner_build = builds.get(&machine.id).cloned().map(MachineBuildDto::from);
            machine
        })
        .collect()
}

#[derive(Debug, Serialize)]
struct MachineListResponse {
    machines: Vec<MachineDto>,
}

#[derive(Debug, Serialize)]
pub(crate) struct MachineResponse {
    pub(crate) machine: MachineDto,
}

/// `GET /api/v1/machines[?namespace=]` -> `{"machines": [MachineDto...]}`.
/// Each machine: `id, namespace, name, runnerVersion, capabilities,
/// onlineState, lastSeenAt, createdAt, updatedAt, runnerBuild?` (camelCase;
/// `runnerBuild` is `{id, platform, version, sha256}` of the build the
/// connected runner said it is on). Users only see
/// machines in their own namespace; admins see all (or filter by `namespace`).
async fn list_machines(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<MachineListResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let requested = query
        .get("namespace")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let namespace = effective_namespace(&caller, requested);
    let rows = state
        .store
        .list_machines(namespace.as_deref())
        .await
        .map_err(ApiError::from_store)?;
    let machines = rows.into_iter().map(MachineDto::from).collect();
    Ok(Json(MachineListResponse {
        machines: with_runner_builds(&state, machines).await,
    }))
}

/// `GET /api/v1/machines/{id}` -> `{"machine": MachineDto}` (404
/// `machine_not_found` when unknown or in another namespace).
async fn get_machine(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<MachineResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let row = state
        .store
        .get_machine(&id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found("machine_not_found", format!("machine {id} not found"))
        })?;
    let machines = with_runner_builds(&state, vec![MachineDto::from(row)]).await;
    Ok(Json(MachineResponse {
        machine: machines
            .into_iter()
            .next()
            .expect("one machine in, one machine out"),
    }))
}

// ---------------------------------------------------------------------------
// Model catalog
// ---------------------------------------------------------------------------

/// `GET /api/v1/models[?agent=]` -> 200 `ModelCatalogResponse{models, source,
/// updatedAt}`.
///
/// Client auth (Admin or User). Without `agent` returns every model in catalog
/// order; with `agent` returns generic models (`agents: null`) plus models
/// listing that agent, also in catalog order. An agent listed by no model
/// yields an empty `models` list (200), never 404.
async fn list_models(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Json<ModelCatalogResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let agent = query
        .get("agent")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let snap = state.model_catalog.snapshot().await;
    // The catalog answers for the agents it serves (with `machine`, each
    // model says whether that machine can use it; with `session`, the
    // session's machine is taken). Any other agent — and a catalog that is
    // off or has no gateway for the agent — lists the static catalog.
    let serves = !snap.disabled
        && agent.is_some_and(|agent| berry_protocol::RELAY_AGENTS.contains(&agent))
        && snap
            .sources
            .iter()
            .any(|entry| agent.is_some_and(|agent| entry.source.serves(agent)));
    if !serves {
        let models = filter_models_for_agent(&state.model_catalog_models, agent);
        return Ok(Json(ModelCatalogResponse {
            models,
            source: state.model_catalog_source.clone(),
            updated_at: state.model_catalog_updated_at,
            current_effort_id: None,
        }));
    }
    let agent = agent.unwrap_or_default();
    let scope = query
        .get("session")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut machine = query
        .get("machine")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut current: Option<(String, Option<String>)> = None;
    let mut session_effort: Option<String> = None;
    if let Some(id) = scope {
        let session = fetch_session_for_caller(&state, &caller, &id).await?;
        session_effort = session
            .reasoning_effort
            .clone()
            .or_else(|| session_effort_from_metadata(session.metadata.as_ref()));
        machine = session
            .machine_id
            .clone()
            .filter(|m| !m.trim().is_empty())
            .or(machine);
        current = session.model.clone().map(|model| {
            (
                model,
                session
                    .metadata
                    .as_ref()
                    .and_then(|metadata| metadata.get("modelSourceId"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            )
        });
    }
    let rows = match (&machine, agent) {
        (Some(machine_id), "claude") => crate::model_catalog::plan::claude_picker_rows(
            &snap,
            machine_id,
            current
                .as_ref()
                .map(|(model, source)| (source.clone().unwrap_or_default(), model.clone()))
                .as_ref()
                .map(|(source, model)| (source.as_str(), model.as_str())),
        ),
        (Some(machine_id), _) => crate::model_catalog::plan::dsh_picker_rows(
            &snap,
            machine_id,
            current
                .as_ref()
                .map(|(model, source)| (model.as_str(), source.as_deref())),
        ),
        // No machine asked: every ticked model of every gateway, with no
        // availability to state.
        (None, _) => crate::model_catalog::plan::picker_rows_without_machine(&snap, agent),
    };
    let rows = crate::model_catalog::plan::first_of_each_value(rows);
    let models = rows
        .into_iter()
        .map(|row| ModelInfo {
            id: row.value,
            name: Some(row.name),
            provider: row.source_id.clone(),
            group: Some(agent.to_string()),
            description: None,
            context_window: None,
            max_output_tokens: None,
            reasoning_effort_options: row.efforts,
            default_reasoning_effort: None,
            supports_vision: None,
            agents: Some(vec![agent.to_string()]),
            tags: Vec::new(),
            deprecated: None,
            source_id: row.source_id,
            source_name: row.source_name,
            available: machine.is_some().then_some(row.available),
            unavailable_reason: row.unavailable_reason.map(str::to_string),
            is_current: current.is_some().then_some(row.is_current),
        })
        .collect();
    Ok(Json(ModelCatalogResponse {
        models,
        source: "catalog".to_string(),
        updated_at: Some(snap.updated_at),
        current_effort_id: session_effort,
    }))
}

// ---------------------------------------------------------------------------
// Devices (push notification registration)
// ---------------------------------------------------------------------------

/// Maximum `platform` length in characters (`devices.platform` VARCHAR(32)).
const DEVICE_PLATFORM_MAX_CHARS: usize = 32;
/// Maximum `pushToken` length in characters (`devices.push_token` VARCHAR(512)).
const DEVICE_PUSH_TOKEN_MAX_CHARS: usize = 512;
/// Maximum optional `deviceId` length in characters (`devices.device_id` VARCHAR(128)).
const DEVICE_ID_MAX_CHARS: usize = 128;

#[derive(Debug, Serialize)]
struct DeviceResponse {
    device: DeviceDto,
}

fn invalid_device(message: impl Into<String>) -> ApiError {
    ApiError::bad_request("invalid_device", message)
}

/// `POST /api/v1/devices` -> 200 `{"device": DeviceDto}`.
///
/// Client auth only (Admin or User). Body: `{platform, pushToken,
/// deviceId?}`. `platform` must be 1-32 chars, `pushToken` 1-512 chars,
/// `deviceId` optional and at most 128 chars; violations are 400
/// `invalid_device`. Idempotent on `(platform, pushToken)`: registering an
/// existing token updates `userId`/`deviceId`/`updatedAt` and returns the same
/// device `id`. User callers bind the device to their own `user_id`; admin
/// callers register an unowned device (`userId: null`).
async fn register_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<RegisterDeviceRequest>, JsonRejection>,
) -> Result<Json<DeviceResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let platform = req.platform.trim();
    if platform.is_empty() || platform.chars().count() > DEVICE_PLATFORM_MAX_CHARS {
        return Err(invalid_device(format!(
            "platform must be 1-{DEVICE_PLATFORM_MAX_CHARS} characters"
        )));
    }
    let push_token = req.push_token.trim();
    if push_token.is_empty() || push_token.chars().count() > DEVICE_PUSH_TOKEN_MAX_CHARS {
        return Err(invalid_device(format!(
            "pushToken must be 1-{DEVICE_PUSH_TOKEN_MAX_CHARS} characters"
        )));
    }
    let device_id = req
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(device_id) = device_id
        && device_id.chars().count() > DEVICE_ID_MAX_CHARS
    {
        return Err(invalid_device(format!(
            "deviceId must be at most {DEVICE_ID_MAX_CHARS} characters"
        )));
    }
    let row = state
        .store
        .upsert_device(caller.user_id(), platform, push_token, device_id)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(DeviceResponse {
        device: row.to_dto(),
    }))
}

/// `GET /api/v1/devices` -> 200 `{"devices": [DeviceDto...]}`.
///
/// User callers see only their own devices; admin callers see all devices.
async fn list_devices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<DeviceListResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let rows = state
        .store
        .list_devices(caller.user_id())
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(DeviceListResponse {
        devices: rows.iter().map(DeviceRow::to_dto).collect(),
    }))
}

/// `DELETE /api/v1/devices/{id}` -> 204 `No Content`.
///
/// A user may delete only their own device; a missing device or one owned by
/// another user is 404 `device_not_found`. Admin callers may delete any.
async fn delete_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let deleted = state
        .store
        .delete_device(&id, caller.user_id())
        .await
        .map_err(ApiError::from_store)?;
    if !deleted {
        return Err(ApiError::not_found(
            "device_not_found",
            format!("device {id} not found"),
        ));
    }
    Ok(StatusCode::NO_CONTENT)
}
