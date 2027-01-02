//! REST API (`/api/v1`) core session/prompt routes and router assembly.

use std::collections::HashMap;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware;
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use berry_protocol::{
    API_VERSION, AttachmentRef, CancelCommandParams, CommandResponse, HealthResponse,
    MessageStateDto, MessageStatesRequest, MessageStatesResponse, PROTOCOL_VERSION,
    PromptCommandParams, PromptSession, QueuedPromptActionResponse, RespondPermissionParams,
    RespondQuestionParams, SessionQueueResponse, methods,
};
use berry_store::{NewMessage, SessionRow};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::sync::mpsc;

use crate::auth::{
    Caller, bearer_from_headers, refuse_non_bot_tools, refuse_tool_tokens, resolve_caller,
};
use crate::error::ApiError;
pub(crate) use crate::machines_http::MachineResponse;
pub(crate) use crate::messages_http::next_turn_identity;
pub(crate) use crate::sessions_http::{
    MAX_SESSION_TITLE_CHARS, decorate_session_dto_for_caller, fetch_session_for_caller,
    initial_read_version, maybe_auto_title, reader_key, unread_content_count,
};
use crate::state::{ActiveTurn, AppState, CommandMeta, RunnerHandle, now_ms};
use crate::turn_ledger as ledger;
use crate::ws_util::notification;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/api/v1/version", get(version_info))
        .merge(crate::metrics_http::router())
        .merge(crate::auth_http::router())
        .merge(crate::sessions_http::router())
        .merge(crate::agent_profile::router())
        .merge(crate::fork_http::router())
        // Session operations (`session_ops`): restart and clear a
        // conversation, read what became of a command.
        .route(
            "/api/v1/sessions/{id}/restart",
            post(crate::session_ops::restart_session),
        )
        .route(
            "/api/v1/sessions/{id}/force-stop",
            post(crate::session_ops::force_stop_session),
        )
        .route(
            "/api/v1/sessions/{id}/clear",
            post(crate::session_ops::clear_session),
        )
        .route(
            "/api/v1/commands/{command_id}",
            get(crate::session_ops::get_command),
        )
        .merge(crate::messages_http::router())
        .route(
            "/api/v1/sessions/{id}/timeline",
            get(crate::timeline::handler),
        )
        .merge(crate::sse_snapshot_http::router())
        .merge(crate::search_usage_http::router())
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
            berry_tools::routes::SESSION_TASKS,
            get(crate::session_tasks_http::list).post(crate::session_tasks_http::create),
        )
        .route(
            "/api/v1/sessions/{id}/tasks/history",
            get(crate::session_tasks_http::history),
        )
        .route(
            berry_tools::routes::SESSION_TASK,
            patch(crate::session_tasks_http::update).delete(crate::session_tasks_http::delete),
        )
        .route(
            berry_tools::routes::SESSION_TASK_RUN,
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
            berry_tools::routes::SESSION_PERMISSION,
            post(respond_permission),
        )
        .route(
            berry_tools::routes::SESSION_QUESTION,
            post(respond_question),
        )
        .merge(crate::mode_goal_http::router())
        .merge(crate::machines_http::router())
        // What a session's machine does for the client (`machine_local`):
        // skills, slash commands, directories, files, Git.
        .merge(crate::machine_local::router())
        .merge(crate::bots::router())
        // What a session's own tools may do: rename it (`session_tools`).
        .merge(crate::session_tools::router())
        .merge(crate::receipts::router())
        // A prompt sent again by hand (`prompt_delivery`).
        .merge(crate::prompt_delivery::router())
        .merge(crate::drafts::router())
        .merge(crate::session_restarts::router())
        // The builds of the runner the hub keeps, and a machine's runner
        // brought to one (`runner_builds`).
        .merge(crate::runner_builds::router())
        .merge(crate::devices_http::router())
        .merge(crate::mcp_http::router())
        // Browsers that asked to be woken by a push (`push`).
        .merge(crate::push::router())
        // What the hub tells a person through, and what became of each channel (`notify`).
        .merge(crate::notify::router())
        // W5-6 unified notice acknowledgement (`POST /api/v1/notices/{id}/ack`).
        .merge(crate::notice_planner::router())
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
            axum::routing::any(crate::relay::relay).layer(middleware::from_fn_with_state(
                state.clone(),
                crate::relay::inflight_middleware,
            )),
        )
        .route("/ws/v1/runner", get(crate::ws_runner::runner_ws_handler))
        .route(
            "/ws/v1/runner-relay",
            get(crate::relay_ws::runner_relay_ws_handler),
        )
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
            berry_tools::routes::FILES,
            post(crate::files::upload_file).get(crate::files::list_files),
        )
        .route(
            "/api/v1/files/{id}",
            get(crate::files::get_file)
                .patch(crate::files::patch_file)
                .delete(crate::files::delete_file),
        )
        .route(
            "/api/v1/files/{id}/content",
            get(crate::files::download_file),
        )
        .route(
            "/api/v1/files/{id}/download-ticket",
            post(crate::files::create_download_ticket),
        )
        .route(
            berry_tools::routes::FILES_UPLOADS,
            post(crate::files::init_upload),
        )
        .route(
            berry_tools::routes::FILES_UPLOAD_CHUNK,
            put(crate::files::upload_chunk),
        )
        .route(
            berry_tools::routes::FILES_UPLOAD_COMPLETE,
            post(crate::files::complete_upload),
        )
        .route(
            berry_tools::routes::FILES_UPLOAD_ABORT,
            delete(crate::files::abort_upload),
        )
        .route(
            "/api/v1/sessions/{id}/scratchlist",
            get(crate::files::get_scratchlist).put(crate::files::put_scratchlist),
        )
}

/// Resolve the request's client credentials to a [`Caller`]. Accepts the
/// static admin token or a valid human user token from `auth_tokens` —
/// default-denying ALL agent tool tokens (`session-tools`, `bot-tools`,
/// `worker-tools`) under Berry 2.1 P1 (`2.1-W0-01`).
pub(crate) async fn require_client(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Caller, ApiError> {
    refuse_tool_tokens(resolve_caller(state, bearer_from_headers(headers).as_deref()).await?)
}

/// Explicit allowlist auth for routes that Bot Home (`bot-tools`) legitimately
/// calls alongside human clients (bot ledger items, session tasks, peer
/// spawn/prompt/snapshot/permissions). Still refuses `session-tools` and
/// `worker-tools`.
pub(crate) async fn require_bot_or_human(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Caller, ApiError> {
    refuse_non_bot_tools(resolve_caller(state, bearer_from_headers(headers).as_deref()).await?)
}

/// Client auth for transports that cannot set an `Authorization` header on
/// their own (SSE `EventSource`): Bearer header first, then `?token=`.
/// Default-denies all agent tool tokens.
pub(crate) async fn require_client_or_query(
    state: &AppState,
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Caller, ApiError> {
    let header_token = bearer_from_headers(headers);
    let query_token = query
        .get("token")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if header_token.is_none() && query_token.is_some() {
        crate::http_guard::enforce_query_token("http")?;
    }
    let token = header_token.or(query_token);
    refuse_tool_tokens(resolve_caller(state, token.as_deref()).await?)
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

/// Structured compile-time build stamp for this hub binary (`2.2-W0-10` / P9).
pub fn hub_build_stamp(version: &str) -> berry_protocol::BuildStamp {
    berry_protocol::BuildStamp::from_compile_fields(
        version,
        include_str!(concat!(env!("OUT_DIR"), "/build_number.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_git_sha.txt")),
        build_label(),
        include_str!(concat!(env!("OUT_DIR"), "/build_date.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_channel.txt")),
        include_str!(concat!(env!("OUT_DIR"), "/build_target.txt")),
    )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthPoolEntry {
    ok: bool,
    size: u32,
    idle: usize,
    max: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthPools {
    write: HealthPoolEntry,
    read: HealthPoolEntry,
}

/// What `/health` answers: protocol health + build identity + live dual-pool
/// diagnostics. Returns HTTP 503 whenever either pool fails the 2s probe so
/// watchdogs, load balancers, and alerts never mistake a wedged Hub for healthy.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthWithBuild {
    #[serde(flatten)]
    health: HealthResponse,
    build: &'static str,
    hub: berry_protocol::BuildStamp,
    api: berry_protocol::ApiVersionInfo,
    pools: HealthPools,
}

async fn health(State(state): State<AppState>) -> (StatusCode, Json<HealthWithBuild>) {
    let pool_health = state
        .store
        .ping_pools(std::time::Duration::from_secs(2))
        .await;
    let db_ok = pool_health.all_ok();
    let status_code = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let hub = hub_build_stamp(&state.config.hub_version);
    let snap = pool_health.snapshot;
    (
        status_code,
        Json(HealthWithBuild {
            health: HealthResponse {
                status: if db_ok { "ok" } else { "degraded" }.to_string(),
                version: state.config.hub_version.clone(),
                protocol_version: PROTOCOL_VERSION,
                api_version: API_VERSION,
                db_ok,
            },
            build: build_label(),
            hub,
            api: berry_protocol::ApiVersionInfo::default(),
            pools: HealthPools {
                write: HealthPoolEntry {
                    ok: pool_health.write_ok,
                    size: snap.write.size,
                    idle: snap.write.idle,
                    max: snap.write.max,
                },
                read: HealthPoolEntry {
                    ok: pool_health.read_ok,
                    size: snap.read.size,
                    idle: snap.read.idle,
                    max: snap.read.max,
                },
            },
        }),
    )
}

/// `GET /api/v1/version` — structured Hub build identity and API version metadata.
async fn version_info(State(state): State<AppState>) -> Json<berry_protocol::VersionResponse> {
    Json(berry_protocol::VersionResponse {
        hub: hub_build_stamp(&state.config.hub_version),
        api: berry_protocol::ApiVersionInfo::default(),
    })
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
    let caller = require_bot_or_human(&state, &headers).await?;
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
    let caller = require_bot_or_human(&state, &headers).await?;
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
    let caller = require_bot_or_human(&state, &headers).await?;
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
    let caller = require_bot_or_human(&state, &headers).await?;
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
        worktree: None,
    };
    // The session's git worktree (RC-M7), as stored on its metadata when the
    // hub created the session in one: stated to the runner with every prompt
    // so the agent's environment gets the `BERRY_WORKTREE_*` contract.
    stated.worktree = metadata
        .and_then(|meta| meta.get("worktree"))
        .and_then(|value| {
            serde_json::from_value::<berry_protocol::WorktreeInfo>(value.clone()).ok()
        })
        .map(|mut worktree| {
            if worktree.created_at.is_none() {
                worktree.created_at = Some(session.created_at);
            }
            worktree
        });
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
    // P12 in-flight affinity: a session still running a turn on a draining
    // generation (or a connection that reported it in hello) must receive
    // its control frames (approve/answer/cancel/steer/plan/session config)
    // on that same connection until the turn ends.
    let owner_conn = state
        .active_turns
        .read()
        .await
        .get(&session.id)
        .and_then(|turn| turn.conn_id);
    if let Some(conn_id) = owner_conn
        && let Some(handle) = state.runner_by_conn_id(conn_id).await
        && handle.namespace == session.namespace
        && handle.supports_agent(session.agent.as_deref())
    {
        return Ok((machine_id, handle));
    }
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
        if guard.len() >= 4096 {
            guard.clear();
        }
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
pub(crate) async fn dispatch_prompt_in(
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
    let online_runner = match machine_id {
        // No machine assigned: there is nowhere for this prompt to run or
        // wait — refuse it the same way runner_for_session always has.
        None => {
            return Err(ApiError::conflict(
                "runner_unavailable",
                "session has no machine assigned",
            ));
        }
        Some(machine_id) if !state.runners.read().await.contains_key(machine_id) => {
            // Offline: durable queue, handed over on the machine's next hello.
            None
        }
        Some(machine_id) => {
            // Online: namespace and agent checks still apply and a mismatch
            // stays 409 runner_unavailable / agent_unsupported. If the runner
            // disappears while we resolve its handle (disconnect cleanup in
            // flight), this prompt takes the offline queue path instead of
            // surfacing a spurious 409.
            match runner_for_session(state, &session).await {
                Ok((_, runner)) => Some(runner),
                Err(_) if !state.runners.read().await.contains_key(machine_id) => None,
                Err(err) => return Err(err),
            }
        }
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

    // Hub-owned machine admission: a prompt stays in the durable queue
    // while every turn slot on the machine is in use, so waiting is visible
    // (`prompt.wait_changed` -> machine_capacity) instead of disappearing
    // into a runner's private permit FIFO. A session whose queue is non-empty
    // also queues behind its head instead of jumping ahead of it.
    let queue_has_waiting = match state.store.count_queued_prompts(session_id).await {
        Ok(count) => count > 0,
        Err(err) => {
            tracing::warn!(error = %err, session_id = %session_id, "failed to check the session prompt queue");
            true
        }
    };
    let machine_has_slot = match machine_id {
        Some(machine_id) if online_runner.is_some() => {
            crate::machine_admission::machine_can_admit_prompt(state, machine_id, client_message_id)
                .await
        }
        _ => false,
    };
    let session_turn_held = crate::queue::active_turn(state, session_id).await.is_some()
        || ledger::has_in_flight_job(state, session_id).await;
    let queued = !ready || queue_has_waiting || !machine_has_slot || session_turn_held;
    let response = if queued {
        let response = crate::queue::enqueue_prompt_locked(
            state,
            &session,
            prompt,
            command_id,
            client_message_id,
            cwd.as_deref(),
            &resolved_attachments,
        )
        .await?;
        // The queue may already have a dispatchable head (for example a
        // prompt left behind while the machine was full, or a slot that
        // just freed). The scheduler picks the machine-wide fairest head.
        if let Some(machine_id) = machine_id {
            crate::machine_admission::schedule_machine_locked(state, machine_id).await;
        }
        response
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
            attachments: crate::files::with_download_grants(state, &resolved_attachments),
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
        let conn = runner.conn_id;
        ledger::offer_direct(state, session_id, &msg_id, &command_id, &turn_id, conn, now).await;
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
                    turn_id: Some(turn_id.clone()),
                    // Dispatch time is not turn start time: `turn.started`
                    // writes the real start; until then this is 0 and the
                    // session is a brief starting placeholder, not running.
                    started_at_ms: 0,
                    waiting_since_ms: now,
                    machine_id: session.machine_id.clone().filter(|m| !m.trim().is_empty()),
                    command_id: Some(command_id.clone()),
                    prompt_message_id: Some(msg_id.clone()),
                    started: false,
                    conn_id: Some(runner.conn_id),
                },
            );
        }
        // The session row holds the live turn (migration 0022): a hub that
        // starts again sees it busy before any runner hello.
        crate::queue::sync_active_turn(state, session_id).await;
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
            ledger::on_send_failed(state, session_id, &turn_id).await;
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
            crate::queue::sync_active_turn(state, session_id).await;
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
        if let Some(machine_id) = machine_id {
            crate::machine_admission::note_machine_slot_changed(state, machine_id);
        }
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
    let cancel_turn_id = params.turn_id.clone();
    if let Err(err) = send_command_frame(&runner, &frame).await {
        // Not sent: the turn was not stopped by anyone, and its ending is
        // told of like any other.
        crate::queue::forget_client_stopped_turn(state, session_id);
        return Err(err);
    }
    ledger::on_cancel_requested(state, session_id, cancel_turn_id.as_deref(), reason).await;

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
