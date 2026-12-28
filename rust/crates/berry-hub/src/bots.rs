//! Bots: a long-running agent its owner talks to (G-05, H-15).
//!
//! A bot is one session — its home chat — that carries the bot's tools, plus
//! a record that says which session that is. Its work is a ledger of items
//! with a log each. The owner's page reads and writes both here
//! (`/api/v1/bots…`); the bot writes its ledger through the same routes with
//! its session's token, and what the owner comments is relayed into the home
//! chat as a message that wakes it.
//!
//! - A bot runs unattended: its home chat starts in the first mode its agent
//!   has in which nothing is held for approval, unless the owner picks another.
//! - What the hub sends on the ledger's behalf carries a client message id of
//!   its own (`berry-bot-kickoff:<bot>`, `berry-item-comment:<event>`), so a
//!   retry never says it twice.
//! - A page learns of a change through `hub.bots.changed` (`list_changes`).
//! - Closing an item is final; a bot whose home chat is gone has failed.

use std::collections::BTreeSet;
use std::time::Duration;

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use berry_protocol::bots::{
    format_request_notice_message, request_notice_local_id, summarize_request_arguments,
};
use berry_protocol::{
    BerryEvent, BerryEventPayload, BotAskOptionDto, BotCountsDto, BotDeletedResponse, BotDto,
    BotItemAskDto, BotItemAskRequest, BotItemCommentRequest, BotItemDto, BotItemEventDto,
    BotItemEventsResponse, BotItemListResponse, BotItemResponse, BotListResponse, BotResponse,
    BotSummaryDto, BotWorkerDto, BotWorkersResponse, CreateBotItemRequest, CreateBotRequest,
    LocalRequest, NeedsYouEntryDto, NeedsYouResponse, UpdateBotItemRequest, UpdateBotRequest,
    methods,
};
use berry_store::{
    BotItemEventRow, BotItemPatch, BotItemRow, BotPatch, BotRow, NewBot, NewBotItem,
    NewBotItemEvent,
};
use serde_json::{Value, json};

use crate::auth::Caller;
use crate::error::ApiError;
use crate::http::{dispatch_prompt, require_client};
use crate::state::{AppState, RunnerHandle};

/// A bot's name, at most.
pub const NAME_MAX_CHARS: usize = 40;
/// A bot's purpose, at most.
pub const PURPOSE_MAX_CHARS: usize = 500;
/// Items one bot's ledger keeps, at most.
pub const MAX_ITEMS: usize = 500;
const TITLE_MAX_CHARS: usize = 200;
const DETAIL_MAX_CHARS: usize = 4000;
const COMMENT_MAX_CHARS: usize = 4000;
const QUESTION_MAX_CHARS: usize = 2000;
const OPTION_MAX_CHARS: usize = 200;
const MAX_OPTIONS: usize = 8;
/// A bot still `creating` after this long lost the process that was creating it.
const CREATION_STALE_MS: i64 = 10 * 60_000;
/// Where a bot's home goes by default: the old hub's place, so a bot's folder
/// is found where it was made.
const HOME_DEFAULT_ROOT: &str = berry_protocol::bots::BOT_HOME_DEFAULT_ROOT;
/// The agents a bot's home chat can be: those the bot's tools were run with.
pub const BOT_AGENT_FLAVORS: [&str; 1] = ["claude"];

const OPEN_STATUSES: [&str; 4] = ["planned", "working", "waiting", "needs_you"];
const KICKOFF_PREFIX: &str = "berry-bot-kickoff:";
const COMMENT_PREFIX: &str = "berry-item-comment:";
const HOME_CHAT_GONE: &str =
    "Its home chat was deleted. Archive this bot and create a new one; its conversations are kept.";

/// What must happen one at a time on a hub, for its bots.
#[derive(Default)]
pub struct BotGates {
    /// Creating a bot is serialized: two with the same name must not both
    /// pass the check.
    pub create: tokio::sync::Mutex<()>,
    /// Pausing and resuming a bot are serialized.
    pub pause: tokio::sync::Mutex<()>,
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/bots", get(list_bots).post(create_bot))
        .route(
            "/api/v1/bots/{bot_id}",
            get(get_bot).patch(update_bot).delete(archive_bot),
        )
        .route(
            "/api/v1/bots/{bot_id}/items",
            get(list_items).post(create_item),
        )
        .route("/api/v1/bots/{bot_id}/items/{item_id}", patch(update_item))
        .route("/api/v1/bots/{bot_id}/items/{item_id}/ask", post(ask_item))
        .route(
            "/api/v1/bots/{bot_id}/items/{item_id}/comments",
            post(comment_item),
        )
        .route(
            "/api/v1/bots/{bot_id}/items/{item_id}/events",
            get(item_events),
        )
        .route("/api/v1/bots/{bot_id}/needs-you", get(needs_you))
        .route("/api/v1/bots/{bot_id}/workers", get(workers))
        .route("/api/v1/machines/{machine_id}/bot-home", post(prepare_home))
}

// ---------------------------------------------------------------------------
// The bot's powers on a prompt
// ---------------------------------------------------------------------------

/// How long a bot's tool token lives; one in use is replaced before then.
const TOOL_TOKEN_TTL_MS: i64 = 7 * 24 * 60 * 60_000;

/// The bot a session is, for the prompt it is sent: none unless the session
/// is a live bot's home chat.
pub(crate) async fn bot_launch(
    state: &AppState,
    session: &berry_store::SessionRow,
) -> Result<Option<berry_protocol::BotLaunch>, ApiError> {
    let Some(bot_id) = session
        .metadata
        .as_ref()
        .and_then(|metadata| metadata.get("botId"))
        .and_then(Value::as_str)
    else {
        return Ok(None);
    };
    let bot = state
        .store
        .get_bot(bot_id)
        .await
        .map_err(ApiError::from_store)?;
    let Some(bot) = bot else {
        return Ok(None);
    };
    if bot.home_chat_session_id.as_deref() != Some(session.id.as_str()) || bot.state == "archived" {
        return Ok(None);
    }
    let tool_token = tool_token(state, session).await?;
    Ok(Some(berry_protocol::BotLaunch {
        id: bot.id,
        name: bot.name,
        tool_token,
    }))
}

/// The token a bot's home chat calls the hub with for this turn: the one it
/// has while that has time left, else a new one (the old rows are revoked).
async fn tool_token(
    state: &AppState,
    session: &berry_store::SessionRow,
) -> Result<String, ApiError> {
    let now = crate::state::now_ms();
    if let Some((token, until)) = state.session_tokens.lock().await.get(&session.id)
        && *until > now + 60_000
    {
        return Ok(token.clone());
    }
    let token = crate::auth::generate_token();
    let hash = crate::auth::sha256_hex(&token);
    // The tokens the session had are ended: the one in use is the one kept.
    let _ = state
        .store
        .revoke_tokens_for_subject("session", &session.id)
        .await;
    state
        .store
        .create_auth_token(
            "session",
            &session.id,
            Some(&session.namespace),
            &hash,
            crate::auth::SESSION_TOKEN_SCOPES,
            Some(now + TOOL_TOKEN_TTL_MS),
        )
        .await
        .map_err(ApiError::from_store)?;
    state
        .session_tokens
        .lock()
        .await
        .insert(session.id.clone(), (token.clone(), now + TOOL_TOKEN_TTL_MS));
    Ok(token)
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

fn bot_dto(bot: &BotRow) -> BotDto {
    BotDto {
        id: bot.id.clone(),
        name: bot.name.clone(),
        purpose: bot.purpose.clone(),
        machine_id: bot.machine_id.clone(),
        home_dir: bot.home_dir.clone(),
        agent: bot.agent.clone(),
        model: bot.model.clone(),
        permission_mode: bot.permission_mode.clone(),
        home_chat_session_id: bot.home_chat_session_id.clone(),
        state: bot.state.clone(),
        last_error: bot.last_error.clone(),
        created_at: bot.created_at,
        updated_at: bot.updated_at,
    }
}

fn ask_dto(ask: &Value) -> Option<BotItemAskDto> {
    let question = ask.get("question")?.as_str()?.to_string();
    let options = ask
        .get("options")
        .and_then(Value::as_array)
        .map(|options| {
            options
                .iter()
                .filter_map(|option| {
                    option
                        .get("label")
                        .and_then(Value::as_str)
                        .map(|label| BotAskOptionDto {
                            label: label.to_string(),
                        })
                })
                .collect::<Vec<_>>()
        })
        .filter(|options: &Vec<BotAskOptionDto>| !options.is_empty());
    let recommended = ask
        .get("recommended")
        .and_then(Value::as_i64)
        .filter(|index| {
            options
                .as_ref()
                .is_some_and(|o| *index >= 0 && (*index as usize) < o.len())
        });
    Some(BotItemAskDto {
        question,
        options,
        recommended,
    })
}

fn item_dto(item: &BotItemRow) -> BotItemDto {
    BotItemDto {
        id: item.id.clone(),
        bot_id: item.bot_id.clone(),
        session_id: item.session_id.clone(),
        number: item.number,
        title: item.title.clone(),
        status: item.status.clone(),
        detail: item.detail.clone(),
        ask: item.ask.as_ref().and_then(ask_dto),
        snoozed_until: item.snoozed_until,
        worker_session_id: item.worker_session_id.clone(),
        created_at: item.created_at,
        updated_at: item.updated_at,
    }
}

fn event_dto(event: &BotItemEventRow) -> BotItemEventDto {
    BotItemEventDto {
        id: event.id,
        item_id: event.item_id.clone(),
        seq: event.seq,
        kind: event.kind.clone(),
        actor: event.actor.clone(),
        text: event.text.clone(),
        created_at: event.created_at,
    }
}

/// The sessions working for the bot: the workers of its open items, and the
/// children its receipts wait on.
async fn worker_sessions(state: &AppState, bot: &BotRow) -> Result<Vec<String>, ApiError> {
    let items = state
        .store
        .list_bot_items(&bot.id)
        .await
        .map_err(ApiError::from_store)?;
    let mut sessions: BTreeSet<String> = items
        .iter()
        .filter(|item| OPEN_STATUSES.contains(&item.status.as_str()))
        .filter_map(|item| item.worker_session_id.clone())
        .collect();
    for receipt in state
        .store
        .list_session_receipts(
            bot.home_chat_session_id.as_deref(),
            None,
            Some(&["pending", "delivering"]),
        )
        .await
        .map_err(ApiError::from_store)?
    {
        sessions.insert(receipt.child_session_id);
    }
    Ok(sessions.into_iter().collect())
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

/// A bot with what the page's list shows beside it.
async fn summary(state: &AppState, bot: &BotRow) -> Result<BotSummaryDto, ApiError> {
    let now = crate::state::now_ms();
    let items = state
        .store
        .list_bot_items(&bot.id)
        .await
        .map_err(ApiError::from_store)?;
    let workers = worker_sessions(state, bot).await?;
    let mut needs_you: i64 = items
        .iter()
        .filter(|item| {
            item.status == "needs_you" && item.snoozed_until.is_none_or(|until| until <= now)
        })
        .count() as i64;
    let mut requests_seen: BTreeSet<String> = BTreeSet::new();
    let mut watch = Vec::with_capacity(workers.len() + 1);
    watch.extend(workers.iter().cloned());
    if let Some(home) = bot.home_chat_session_id.as_deref() {
        watch.push(home.to_string());
    }
    for session_id in &watch {
        for (request_id, _, _) in pending_requests(state, session_id).await {
            if requests_seen.insert(format!("{session_id}:{request_id}")) {
                needs_you += 1;
            }
        }
    }
    let machine_online = state.runners.read().await.get(&bot.machine_id).is_some();
    let mut home_chat_active = false;
    if let Some(home) = bot.home_chat_session_id.as_deref() {
        home_chat_active = crate::queue::active_turn(state, home).await.is_some();
    }
    Ok(BotSummaryDto {
        machine_online,
        home_chat_active,
        counts: BotCountsDto {
            needs_you,
            working: items.iter().filter(|item| item.status == "working").count() as i64,
            workers: workers.len() as i64,
        },
        bot: bot_dto(bot),
    })
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

fn namespace_of(caller: &Caller, requested: Option<&str>) -> Result<String, ApiError> {
    match caller {
        Caller::Admin => Ok(requested
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default")
            .to_string()),
        Caller::User { namespace, .. } => {
            if let Some(requested) = requested
                && requested != namespace
            {
                return Err(ApiError::forbidden(
                    "namespace_forbidden",
                    format!("cannot read bots of namespace {requested}"),
                ));
            }
            Ok(namespace.clone())
        }
    }
}

/// The bot `id`, when the caller may see it: archived and other-namespace
/// bots are both `bot_not_found`.
async fn require_bot(state: &AppState, caller: &Caller, id: &str) -> Result<BotRow, ApiError> {
    let bot = state
        .store
        .get_bot(id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|bot| bot.state != "archived" && caller.can_access_namespace(&bot.namespace))
        .ok_or_else(|| ApiError::not_found("bot_not_found", format!("bot {id} not found")))?;
    Ok(bot)
}

/// The item `item_id` of a bot: by id, or by its number (`3`, `#3`).
async fn require_item(
    state: &AppState,
    bot: &BotRow,
    item_id: &str,
) -> Result<BotItemRow, ApiError> {
    let by_number = item_id
        .trim()
        .trim_start_matches('#')
        .parse::<i32>()
        .ok()
        .filter(|number| *number > 0);
    let found = match by_number {
        Some(number) => state.store.get_bot_item_by_number(&bot.id, number).await,
        None => state.store.get_bot_item(item_id).await,
    }
    .map_err(ApiError::from_store)?
    .filter(|item| item.bot_id == bot.id);
    found.ok_or_else(|| ApiError::not_found("item_not_found", format!("item {item_id} not found")))
}

/// Who is writing: `bot` when the call is the home chat's — the caller is that
/// session, or names it — and `user` otherwise. A call naming another session
/// is refused: nothing speaks for the bot but its own chat.
fn actor_of(
    caller: &Caller,
    bot: &BotRow,
    from_session_id: Option<&str>,
) -> Result<&'static str, ApiError> {
    let home = bot.home_chat_session_id.as_deref();
    if let Some(session) = caller.session_id() {
        if Some(session) == home {
            return Ok("bot");
        }
        return Err(ApiError::forbidden(
            "not_bot_home_chat",
            "this session is not the bot's home chat".to_string(),
        ));
    }
    match from_session_id.map(str::trim).filter(|s| !s.is_empty()) {
        None => Ok("user"),
        Some(named) if Some(named) == home => Ok("bot"),
        Some(_) => Err(ApiError::forbidden(
            "not_bot_home_chat",
            "only the bot's home chat may write for the bot".to_string(),
        )),
    }
}

async fn note_changed(state: &AppState, bot: &BotRow, item_id: Option<&str>) {
    crate::list_changes::note_bot(state, &bot.namespace, &bot.id, item_id).await;
}

/// `GET /api/v1/bots` -> `{bots}`, the caller's namespace's, newest first.
async fn list_bots(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<BotListResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let namespace = match &caller {
        Caller::Admin => None,
        Caller::User { namespace, .. } => Some(namespace.clone()),
    };
    let rows = state
        .store
        .list_bots(namespace.as_deref(), false)
        .await
        .map_err(ApiError::from_store)?;
    let mut bots = Vec::with_capacity(rows.len());
    for row in &rows {
        bots.push(summary(&state, row).await?);
    }
    Ok(Json(BotListResponse { bots }))
}

/// `GET /api/v1/bots/{botId}` -> `{bot}`.
async fn get_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<BotResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    Ok(Json(BotResponse {
        bot: summary(&state, &bot).await?,
    }))
}

// ---------------------------------------------------------------------------
// Making, changing and archiving a bot
// ---------------------------------------------------------------------------

/// `~`, `/abs`, `C:\` or `\\server`: a path that means the same wherever the
/// runner was started from.
fn is_absolute_home_path(path: &str) -> bool {
    path == "~"
        || path.starts_with("~/")
        || path.starts_with('/')
        || (path.len() >= 3
            && path.as_bytes()[0].is_ascii_alphabetic()
            && matches!(path.as_bytes()[1], b':' | b'|')
            && matches!(path.as_bytes()[2], b'\\' | b'/'))
        || path.starts_with("\\\\")
}

fn validate_name(name: &str) -> Result<(), ApiError> {
    let chars = name.chars().count();
    if chars == 0
        || chars > NAME_MAX_CHARS
        || name
            .chars()
            .any(|c| c.is_control() || c == '/' || c == '\\')
    {
        return Err(ApiError::bad_request(
            "unusable_name",
            format!(
                "a bot's name is 1 to {NAME_MAX_CHARS} characters, without control characters or slashes"
            ),
        ));
    }
    Ok(())
}

/// The bot's folder on its machine: made when absent, refused when it is
/// somebody else's. Asked of the machine's runner.
async fn prepare_home_on(
    state: &AppState,
    runner: &RunnerHandle,
    path: &str,
    name: &str,
) -> Result<(String, bool), ApiError> {
    if !runner.local {
        return Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "home_prepare_failed",
            "the machine's runner cannot prepare a folder (it is of an older build)",
        ));
    }
    let request = LocalRequest {
        op: "prepareBotHome".to_string(),
        path: Some(path.to_string()),
        name: Some(name.to_string()),
        ..Default::default()
    };
    let params = serde_json::to_value(&request)
        .map_err(|_| ApiError::internal("failed to serialize the request"))?;
    match crate::state::runner_request(
        state,
        runner,
        methods::HUB_LOCAL,
        params,
        Duration::from_secs(20),
    )
    .await
    {
        Ok(value) => {
            let path = value
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let seeded = value
                .get("seeded")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if path.is_empty() || path.starts_with('~') || !path.starts_with('/') {
                return Err(ApiError::new(
                    StatusCode::BAD_GATEWAY,
                    "home_prepare_failed",
                    "the machine answered with a path that is not absolute",
                ));
            }
            Ok((path, seeded))
        }
        Err(err) => Err(ApiError::new(
            StatusCode::BAD_GATEWAY,
            "home_prepare_failed",
            format!("{} ({})", err.message, err.code),
        )),
    }
}

/// `POST /api/v1/machines/{machineId}/bot-home` — the folder a bot would
/// get, before one is made: `{path, seeded}`.
async fn prepare_home(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(machine_id): Path<String>,
    body: Result<Json<Value>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let machine = state
        .store
        .get_machine(&machine_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found(
                "machine_not_found",
                format!("machine {machine_id} not found"),
            )
        })?;
    let runner = state
        .runners
        .read()
        .await
        .get(&machine.id)
        .cloned()
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "machine_offline",
                "the machine's runner is not connected",
            )
        })?;
    let path = req
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let name = req
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    validate_name(&name)?;
    let path = if path.is_empty() {
        format!(
            "{HOME_DEFAULT_ROOT}/{}",
            berry_protocol::bots::bot_home_slug(&name)
        )
    } else {
        path
    };
    if !is_absolute_home_path(&path) {
        return Err(ApiError::bad_request(
            "invalid_path",
            "path must be absolute or start with ~",
        ));
    }
    let (path, seeded) = prepare_home_on(&state, &runner, &path, &name).await?;
    Ok(Json(json!({ "path": path, "seeded": seeded })))
}

/// `POST /api/v1/bots` -> 201 `{bot}`.
///
/// The home chat's id is fixed before the session is made, and the bot's
/// record written before it — so the session's first prompt already finds the
/// bot, and gets the bot's tools. Refused: 400 `unusable_name` / `unknown_agent`
/// / `invalid_permission_mode`, 409 `name_taken`, 404 `machine_not_found`,
/// 503 `machine_offline`, 502 `home_prepare_failed` / `home_chat_spawn_failed`.
async fn create_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<CreateBotRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<BotResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let namespace = namespace_of(&caller, None)?;
    let name = req.name.trim().to_string();
    validate_name(&name)?;
    let purpose = req
        .purpose
        .as_deref()
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    if purpose.chars().count() > PURPOSE_MAX_CHARS {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("a bot's purpose is at most {PURPOSE_MAX_CHARS} characters"),
        ));
    }
    let agent = req
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("claude")
        .to_string();
    if !BOT_AGENT_FLAVORS.contains(&agent.as_str()) {
        return Err(ApiError::bad_request(
            "unknown_agent",
            format!(
                "{agent} cannot be a bot's brain; one of: {}",
                BOT_AGENT_FLAVORS.join(", ")
            ),
        ));
    }
    let modes = berry_protocol::permission_modes_for_flavor(&agent);
    let permission_mode = match req
        .permission_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(mode) if modes.contains(&mode) => Some(mode.to_string()),
        Some(mode) => {
            return Err(ApiError::bad_request(
                "invalid_permission_mode",
                format!("{mode} is not a permission mode {agent} has"),
            ));
        }
        None => berry_protocol::unrestricted_permission_mode(&agent)
            .or_else(|| modes.first().copied())
            .map(str::to_string),
    };
    let slug = berry_protocol::bots::bot_home_slug(&name);
    let home_dir = req
        .home_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{HOME_DEFAULT_ROOT}/{slug}"));
    if req
        .home_dir
        .as_deref()
        .is_some_and(|p| !p.trim().is_empty())
        && !is_absolute_home_path(&home_dir)
    {
        return Err(ApiError::bad_request(
            "invalid_path",
            "path must be absolute or start with ~",
        ));
    }
    if !req
        .home_dir
        .as_deref()
        .is_some_and(|p| !p.trim().is_empty())
        && slug.is_empty()
    {
        return Err(ApiError::bad_request(
            "unusable_name",
            "the name has no character a folder can be made of; give a home directory",
        ));
    }

    let machine = state
        .store
        .get_machine(&req.machine_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|machine| caller.can_access_machine(machine))
        .ok_or_else(|| {
            ApiError::not_found(
                "machine_not_found",
                format!("machine {} not found", req.machine_id),
            )
        })?;
    if machine.namespace != namespace {
        return Err(ApiError::not_found(
            "machine_not_found",
            format!("machine {} not found", req.machine_id),
        ));
    }

    let _creating = state.bot_gates.create.lock().await;
    if state
        .store
        .bot_name_taken(&namespace, &name)
        .await
        .map_err(ApiError::from_store)?
    {
        return Err(ApiError::conflict(
            "name_taken",
            format!("a bot named {name} already exists"),
        ));
    }
    let runner = state
        .runners
        .read()
        .await
        .get(&machine.id)
        .cloned()
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "machine_offline",
                "the machine's runner is not connected",
            )
        })?;
    if !runner.supports_agent(Some(agent.as_str())) {
        return Err(ApiError::bad_request(
            "unknown_agent",
            format!(
                "{agent} cannot be a bot's brain; one of: {}",
                BOT_AGENT_FLAVORS.join(", ")
            ),
        ));
    }
    let (home_dir, _seeded) = prepare_home_on(&state, &runner, &home_dir, &name).await?;

    let bot_id = state.gen_id("bot");
    let home_chat_id = state.gen_id("sess");
    let bot = state
        .store
        .insert_bot(NewBot {
            id: bot_id.clone(),
            namespace: namespace.clone(),
            name: name.clone(),
            purpose: purpose.clone(),
            machine_id: machine.id.clone(),
            home_dir: home_dir.clone(),
            agent: agent.clone(),
            model: req.model.clone().filter(|m| !m.trim().is_empty()),
            permission_mode: permission_mode.clone(),
            home_chat_session_id: Some(home_chat_id.clone()),
            created_at: None,
        })
        .await
        .map_err(|err| match err {
            berry_store::StoreError::Conflict(_) => {
                ApiError::conflict("name_taken", format!("a bot named {name} already exists"))
            }
            other => ApiError::from_store(other),
        })?;
    note_changed(&state, &bot, None).await;

    // The home chat: an ordinary session of the machine, named after the bot,
    // marked as the bot's so every prompt of it carries the bot's tools.
    let metadata = json!({
        "name": name,
        "botId": bot_id,
        "flavor": agent,
        "permissionMode": permission_mode,
    });
    let made = state
        .store
        .create_session(berry_store::NewSession {
            id: Some(home_chat_id.clone()),
            namespace: Some(namespace.clone()),
            machine_id: Some(machine.id.clone()),
            tag: None,
            agent: Some(agent.clone()),
            model: req.model.clone().filter(|m| !m.trim().is_empty()),
            cwd: Some(home_dir.clone()),
            metadata: Some(metadata),
        })
        .await;
    let session = match made {
        Ok(session) => session,
        Err(err) => {
            let failed = state
                .store
                .update_bot(
                    &bot_id,
                    BotPatch {
                        state: Some("failed".to_string()),
                        last_error: Some(Some("The home chat could not be opened.".to_string())),
                        ..Default::default()
                    },
                )
                .await;
            if let Err(err) = failed {
                tracing::warn!(error = %err, bot_id = %bot_id, "a bot could not be marked failed");
            }
            note_changed(&state, &bot, None).await;
            return Err(ApiError::new(
                StatusCode::BAD_GATEWAY,
                "home_chat_spawn_failed",
                format!("the home chat could not be opened: {err}"),
            ));
        }
    };
    let _ = state
        .store
        .set_session_title_manual(&session.id, &name)
        .await;
    let bot = state
        .store
        .update_bot(
            &bot_id,
            BotPatch {
                state: Some("active".to_string()),
                last_error: Some(None),
                ..Default::default()
            },
        )
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or(bot);
    crate::list_changes::note(&state, &namespace, &session.id, "session").await;
    note_changed(&state, &bot, None).await;

    // What a bot is told first; once, whatever becomes of the retry.
    if let Err(err) = dispatch_prompt(
        &state,
        &Caller::Admin,
        &session.id,
        &berry_protocol::bots::bot_kickoff_message(&name, &purpose),
        None,
        Some(&format!("{KICKOFF_PREFIX}{bot_id}")),
        &[],
    )
    .await
    {
        tracing::warn!(error = %err, bot_id = %bot_id, "a bot's first message could not be sent");
    }
    Ok((
        StatusCode::CREATED,
        Json(BotResponse {
            bot: summary(&state, &bot).await?,
        }),
    ))
}

/// `PATCH /api/v1/bots/{botId}`: the purpose, and pausing or resuming.
///
/// Pausing stops the home chat's schedules and records them; resuming puts
/// each back on its old schedule — not now — and leaves alone one the owner
/// changed meanwhile. 409 `bot_not_pausable` from any other state.
async fn update_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    body: Result<Json<UpdateBotRequest>, JsonRejection>,
) -> Result<Json<BotResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let mut patch = BotPatch::default();
    let mut resumed: Option<String> = None;
    if let Some(purpose) = req.purpose.as_deref() {
        let purpose = purpose.trim();
        if purpose.chars().count() > PURPOSE_MAX_CHARS {
            return Err(ApiError::bad_request(
                "invalid_request",
                format!("a bot's purpose is at most {PURPOSE_MAX_CHARS} characters"),
            ));
        }
        patch.purpose = Some(purpose.to_string());
    }
    if let Some(paused) = req.paused {
        let _pausing = state.bot_gates.pause.lock().await;
        let now = crate::state::now_ms();
        let home = bot.home_chat_session_id.clone();
        let tasks = match home.as_deref() {
            Some(home) => state
                .store
                .list_session_tasks(home)
                .await
                .map_err(ApiError::from_store)?,
            None => Vec::new(),
        };
        if paused {
            if bot.state != "active" {
                return Err(ApiError::conflict(
                    "bot_not_pausable",
                    format!("a {} bot cannot be paused", bot.state),
                ));
            }
            // The record is written before the schedules are stopped: a pause
            // cut short must still be resumable.
            let mut recorded: Vec<Value> = bot.paused_tasks.as_array().cloned().unwrap_or_default();
            for task in tasks.iter().filter(|task| task.state == "active") {
                recorded.push(json!({
                    "id": task.id,
                    "fingerprint": task_fingerprint(task),
                    "nextRunAt": task.next_run_at,
                }));
            }
            patch.paused_tasks = Some(Value::Array(recorded));
            patch.state = Some("paused".to_string());
            let bot = state
                .store
                .update_bot(&bot.id, patch.clone())
                .await
                .map_err(ApiError::from_store)?
                .unwrap_or(bot);
            for task in tasks.iter().filter(|task| task.state == "active") {
                if let Err(err) = crate::session_tasks_http::pause(&state, task, now).await {
                    tracing::warn!(error = %err, task_id = %task.id, "a bot's schedule could not be paused");
                }
            }
            note_changed(&state, &bot, None).await;
            return Ok(Json(BotResponse {
                bot: summary(&state, &bot).await?,
            }));
        }
        if bot.state != "paused" {
            return Err(ApiError::conflict(
                "bot_not_pausable",
                format!("a {} bot cannot be resumed", bot.state),
            ));
        }
        // Only a schedule the owner left alone goes back, on its old time.
        let recorded: Vec<Value> = bot.paused_tasks.as_array().cloned().unwrap_or_default();
        let current: Vec<_> = tasks
            .iter()
            .filter(|task| task.state == "paused")
            .cloned()
            .collect();
        for task in &current {
            let same = recorded.iter().any(|entry| {
                entry.get("id").and_then(Value::as_str) == Some(task.id.as_str())
                    && entry.get("fingerprint").and_then(Value::as_str)
                        == Some(task_fingerprint(task).as_str())
            });
            if !same {
                continue;
            }
            if let Err(err) = crate::session_tasks_http::resume(&state, task, now).await {
                tracing::warn!(error = %err, task_id = %task.id, "a bot's schedule could not be resumed");
            }
        }
        let still: Vec<Value> = recorded
            .into_iter()
            .filter(|entry| {
                current.iter().any(|task| {
                    task.id == entry.get("id").and_then(Value::as_str).unwrap_or_default()
                })
            })
            .collect();
        patch.paused_tasks = Some(Value::Array(still));
        patch.state = Some("active".to_string());
        patch.last_error = Some(None);
        resumed = home;
    }
    let bot = state
        .store
        .update_bot(&bot.id, patch)
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or(bot);
    note_changed(&state, &bot, None).await;
    // What its workers replied while it was paused is waiting for it.
    if let Some(home) = resumed {
        state.receipts.release_held(&state, &home).await;
    }
    Ok(Json(BotResponse {
        bot: summary(&state, &bot).await?,
    }))
}

/// What identifies a schedule across a pause: its kind, prompts, interval and
/// run limit, hashed.
fn task_fingerprint(task: &berry_store::SessionTaskRow) -> String {
    crate::blobs::sha256_hex(
        format!(
            "[{:?},{:?},{:?},{:?}]",
            task.kind, task.items, task.interval_ms, task.max_runs
        )
        .as_bytes(),
    )
}

/// `DELETE /api/v1/bots/{botId}`: the bot stops being one. Its home chat and
/// worker sessions are kept.
async fn archive_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<BotDeletedResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let bot = state
        .store
        .update_bot(
            &bot.id,
            BotPatch {
                state: Some("archived".to_string()),
                paused_tasks: Some(Value::Array(Vec::new())),
                ..Default::default()
            },
        )
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or(bot);
    note_changed(&state, &bot, None).await;
    // Its schedules stop with it; nothing waits for them to.
    if let Some(home) = bot.home_chat_session_id.as_deref()
        && let Ok(tasks) = state.store.list_session_tasks(home).await
    {
        let now = crate::state::now_ms();
        for task in tasks.iter().filter(|task| task.state == "active") {
            let _ = crate::session_tasks_http::pause(&state, task, now).await;
        }
    }
    Ok(Json(BotDeletedResponse { ok: true }))
}

/// A home chat deleted or archived: its bot cannot run. Called by the hub
/// where a session goes.
pub async fn home_chat_gone(state: &AppState, session_id: &str) {
    let Ok(Some(bot)) = state.store.get_bot_by_home_chat(session_id).await else {
        return;
    };
    if bot.state == "archived" {
        return;
    }
    let bot = state
        .store
        .update_bot(
            &bot.id,
            BotPatch {
                state: Some("failed".to_string()),
                last_error: Some(Some(HOME_CHAT_GONE.to_string())),
                paused_tasks: Some(Value::Array(Vec::new())),
                home_chat_session_id: Some(None),
                ..Default::default()
            },
        )
        .await;
    match bot {
        Ok(Some(bot)) => note_changed(state, &bot, None).await,
        Ok(None) => {}
        Err(err) => {
            tracing::warn!(error = %err, session_id, "a bot whose home chat is gone could not be marked failed")
        }
    }
}

/// An event of some session arrived. When one of a bot's workers raises a
/// request, the bot is told, once per request, and can then decide; and the
/// owner's lists read those requests, so every bot that shows them is
/// announced. Off the event's path.
pub fn event_arrived(state: &AppState, session_id: &str, event: &BerryEvent) {
    let mut raised = None;
    let mut changed = false;
    match &event.payload {
        BerryEventPayload::PermissionRequested { request } => {
            changed = true;
            let tool = request
                .title
                .as_deref()
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .or(request.kind.as_deref())
                .unwrap_or("request")
                .to_string();
            let about = request
                .input
                .clone()
                .filter(|input| !input.is_null())
                .or_else(|| request.description.clone().map(Value::String));
            raised = Some((request.request_id.clone(), tool, about));
        }
        BerryEventPayload::QuestionRequested { question } => {
            changed = true;
            let about = question
                .prompt
                .clone()
                .map(Value::String)
                .or_else(|| question.fields.clone());
            raised = Some((question.request_id.clone(), "question".to_string(), about));
        }
        BerryEventPayload::PermissionResolved { .. }
        | BerryEventPayload::PermissionCancelled { .. }
        | BerryEventPayload::QuestionResolved { .. }
        | BerryEventPayload::QuestionCancelled { .. } => changed = true,
        _ => {}
    }
    if !changed {
        return;
    }
    let raised = raised.map(|(request_id, tool, about)| {
        (
            request_id,
            tool,
            summarize_request_arguments(about.as_ref(), REQUEST_SUMMARY_MAX_CHARS),
        )
    });
    let state = state.clone();
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        // The projection is written before this runs; what is still open
        // decides whether the session is held up.
        let blocked = pending_requests(&state, &session_id).await.len() > 0;
        state.receipts.blocked_changed(&session_id, blocked);
        requests_changed(&state, &session_id, raised).await;
    });
}

/// How much of what a request is about travels into the bot's chat.
const REQUEST_SUMMARY_MAX_CHARS: usize = 200;

/// Bots that wait on this session as a worker: it is attached to one of
/// their open items, or their home chat awaits a receipt from it.
async fn bots_waiting_on(state: &AppState, session_id: &str) -> Result<Vec<BotRow>, ApiError> {
    let with_item: BTreeSet<String> = state
        .store
        .list_open_items_for_worker(session_id)
        .await
        .map_err(ApiError::from_store)?
        .into_iter()
        .map(|item| item.bot_id)
        .collect();
    let bots = state
        .store
        .list_bots(None, false)
        .await
        .map_err(ApiError::from_store)?;
    let mut waiting = Vec::new();
    for bot in bots {
        if with_item.contains(&bot.id) {
            waiting.push(bot);
            continue;
        }
        if let Some(home) = bot.home_chat_session_id.as_deref()
            && state
                .receipts
                .children_of(state, home)
                .await
                .iter()
                .any(|child| child == session_id)
        {
            waiting.push(bot);
        }
    }
    Ok(waiting)
}

/// A session's pending requests changed: some were raised, or some were
/// answered.
async fn requests_changed(
    state: &AppState,
    session_id: &str,
    raised: Option<(String, String, Option<String>)>,
) {
    let bots = match bots_waiting_on(state, session_id).await {
        Ok(bots) => bots,
        Err(err) => {
            tracing::warn!(error = %err, session_id, "the bots waiting on a session could not be read");
            return;
        }
    };
    for bot in &bots {
        // The event names the bot's ledger, as every bot-items-changed does;
        // which session's requests moved is not part of it.
        note_changed(state, bot, None).await;
    }
    let Some((request_id, tool, summary)) = raised else {
        return;
    };
    if bots.is_empty() {
        return;
    }
    let worker_name = state
        .store
        .get_session(session_id)
        .await
        .ok()
        .flatten()
        .and_then(|session| session.title)
        .map(|title| title.trim().to_string())
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| session_id.chars().take(8).collect());
    for bot in &bots {
        // A paused bot is not started by its workers; the request waits
        // under "Needs you".
        if bot.state != "active" || bot.home_chat_session_id.as_deref() == Some(session_id) {
            continue;
        }
        let Some(home) = bot.home_chat_session_id.as_deref() else {
            continue;
        };
        let local_id = request_notice_local_id(session_id, &request_id);
        let already = match state.store.find_message_by_local_id(home, &local_id).await {
            Ok(Some(_)) => true,
            Ok(None) => matches!(
                state.store.find_queued_prompt(home, &local_id).await,
                Ok(Some(_))
            ),
            Err(err) => {
                tracing::warn!(error = %err, "a request notice could not be looked up");
                false
            }
        };
        if already {
            continue;
        }
        let text = format_request_notice_message(
            session_id,
            &worker_name,
            &request_id,
            &tool,
            summary.as_deref(),
        );
        match crate::http::dispatch_prompt(
            state,
            &Caller::Admin,
            home,
            &text,
            None,
            Some(&local_id),
            &[],
        )
        .await
        {
            Ok(_) => note_changed(state, bot, None).await,
            Err(err) => tracing::warn!(
                error = %err,
                bot_id = %bot.id,
                session_id,
                request_id,
                "a request notice could not reach the bot"
            ),
        }
    }
}

/// At startup: a bot still being made when the hub stopped is failed, so its
/// name can be used again.
pub async fn sweep(state: &AppState) {
    let before = crate::state::now_ms() - CREATION_STALE_MS;
    match state.store.fail_stale_creating_bots(before).await {
        Ok(count) if count > 0 => tracing::info!(count, "bots left half-made were marked failed"),
        Ok(_) => {}
        Err(err) => tracing::warn!(error = %err, "half-made bots could not be swept"),
    }
}

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

/// `GET /api/v1/bots/{botId}/items` -> `{items}`, oldest first.
async fn list_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<BotItemListResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let items = state
        .store
        .list_bot_items(&bot.id)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(BotItemListResponse {
        items: items.iter().map(item_dto).collect(),
    }))
}

fn validate_title(title: &str) -> Result<String, ApiError> {
    let title = title.trim();
    let chars = title.chars().count();
    if chars == 0 || chars > TITLE_MAX_CHARS {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("an item's title is 1 to {TITLE_MAX_CHARS} characters"),
        ));
    }
    Ok(title.to_string())
}

fn validate_detail(detail: &str) -> Result<String, ApiError> {
    if detail.chars().count() > DETAIL_MAX_CHARS {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("an item's detail is at most {DETAIL_MAX_CHARS} characters"),
        ));
    }
    Ok(detail.trim().to_string())
}

/// A worker the bot may use: a session of the bot's namespace.
async fn require_worker(state: &AppState, bot: &BotRow, session_id: &str) -> Result<(), ApiError> {
    let session = state
        .store
        .get_session(session_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|session| session.namespace == bot.namespace);
    match session {
        Some(_) => Ok(()),
        None => Err(ApiError::not_found(
            "worker_not_found",
            format!("worker session {session_id} not found"),
        )),
    }
}

/// The bot's item asked for in `req`'s path, for the ledger's writes.
async fn write_target(
    state: &AppState,
    caller: &Caller,
    bot_id: &str,
    item_id: &str,
    from_session_id: Option<&str>,
) -> Result<(BotRow, BotItemRow, &'static str), ApiError> {
    let bot = require_bot(state, caller, bot_id).await?;
    let item = require_item(state, &bot, item_id).await?;
    let actor = actor_of(caller, &bot, from_session_id)?;
    if bot.state != "active" && actor == "bot" {
        return Err(ApiError::forbidden(
            "bot_not_active",
            format!("a {} bot has no home chat with the bot's powers", bot.state),
        ));
    }
    Ok((bot, item, actor))
}

/// `POST /api/v1/bots/{botId}/items` -> `{item, event}`.
async fn create_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    body: Result<Json<CreateBotItemRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let actor = actor_of(&caller, &bot, req.from_session_id.as_deref())?;
    let home = bot
        .home_chat_session_id
        .clone()
        .ok_or_else(|| ApiError::conflict("bot_not_pausable", "this bot has no home chat"))?;
    let title = validate_title(&req.title)?;
    let detail = validate_detail(req.detail.as_deref().unwrap_or_default())?;
    let status = req
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("planned")
        .to_string();
    if !["planned", "working", "waiting"].contains(&status.as_str()) {
        return Err(ApiError::bad_request(
            "invalid_request",
            "an item starts planned, working or waiting; asking the owner is the ask route"
                .to_string(),
        ));
    }
    if let Some(worker) = req
        .worker_session_id
        .as_deref()
        .filter(|w| !w.trim().is_empty())
    {
        require_worker(&state, &bot, worker).await?;
    }
    let count = state
        .store
        .list_bot_items(&bot.id)
        .await
        .map_err(ApiError::from_store)?
        .len();
    if count >= MAX_ITEMS {
        return Err(ApiError::bad_request(
            "too_many_items",
            format!("a bot's ledger keeps at most {MAX_ITEMS} items"),
        ));
    }
    let created_event = (actor == "bot").then(|| NewBotItemEvent {
        kind: "created".to_string(),
        actor: "bot".to_string(),
        text: String::new(),
        created_at: None,
    });
    let (item, event) = state
        .store
        .insert_bot_item(
            NewBotItem {
                id: None,
                bot_id: bot.id.clone(),
                session_id: home,
                title,
                status,
                detail,
                worker_session_id: req
                    .worker_session_id
                    .clone()
                    .filter(|w| !w.trim().is_empty()),
                created_at: None,
            },
            actor,
            created_event,
        )
        .await
        .map_err(ApiError::from_store)?;
    note_changed(&state, &bot, Some(&item.id)).await;
    Ok(Json(BotItemResponse {
        item: item_dto(&item),
        event: Some(event_dto(&event)),
    }))
}

/// `PATCH /api/v1/bots/{botId}/items/{itemId}` -> `{item}`. A closed item
/// cannot change (409 `item_closed`); `needs_you` is set by asking.
async fn update_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
    body: Result<Json<UpdateBotItemRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let (bot, item, actor) = write_target(
        &state,
        &caller,
        &bot_id,
        &item_id,
        req.from_session_id.as_deref(),
    )
    .await?;
    if item.status == "done" || item.status == "canceled" {
        return Err(ApiError::conflict(
            "item_closed",
            format!(
                "item #{} is {}; create a new one for more work",
                item.number, item.status
            ),
        ));
    }
    let mut patch = BotItemPatch::default();
    let mut changed: Vec<&str> = Vec::new();
    if let Some(title) = req.title.as_deref() {
        patch.title = Some(validate_title(title)?);
        changed.push("title");
    }
    if let Some(detail) = req.detail.as_deref() {
        patch.detail = Some(validate_detail(detail)?);
        changed.push("detail");
    }
    if let Some(snoozed) = req.snoozed_until {
        match snoozed {
            Some(until) if until <= 0 => {
                return Err(ApiError::bad_request(
                    "invalid_request",
                    "snoozedUntil is a time in the future, or null".to_string(),
                ));
            }
            _ => {
                patch.snoozed_until = Some(snoozed);
                changed.push("snooze");
            }
        }
    }
    if let Some(worker) = &req.worker_session_id {
        match worker.as_deref() {
            Some(worker) => require_worker(&state, &bot, worker).await?,
            None => {}
        }
        patch.worker_session_id = Some(worker.clone());
    }
    // One log line for the change, naming what matters most: the worker,
    // then the status, then the rest.
    let mut event: Option<(&str, String)> = None;
    if let Some(worker) = &req.worker_session_id
        && worker != &item.worker_session_id
    {
        event = Some((
            if worker.is_some() {
                "linked"
            } else {
                "unlinked"
            },
            worker
                .clone()
                .or_else(|| item.worker_session_id.clone())
                .unwrap_or_default(),
        ));
    }
    if let Some(status) = req.status.as_deref().map(str::trim) {
        if status == "needs_you" {
            return Err(ApiError::bad_request(
                "invalid_request",
                "an item is put to the owner by asking (the ask route)".to_string(),
            ));
        }
        if !["planned", "working", "waiting", "done", "canceled"].contains(&status) {
            return Err(ApiError::bad_request(
                "invalid_request",
                "unknown item status".to_string(),
            ));
        }
        if status != item.status {
            patch.status = Some(status.to_string());
            // Leaving the question behind: the ask goes with it.
            if item.status == "needs_you" {
                patch.ask = Some(None);
            }
            if event.is_none() {
                event = Some(("status", status.to_string()));
            }
        }
    }
    if !changed.is_empty() && event.is_none() {
        event = Some(("updated", changed.join(",")));
    }
    if patch.title.is_none()
        && patch.detail.is_none()
        && patch.snoozed_until.is_none()
        && patch.worker_session_id.is_none()
        && patch.status.is_none()
    {
        return Ok(Json(BotItemResponse {
            item: item_dto(&item),
            event: None,
        }));
    }
    let logged = event.map(|(kind, text)| NewBotItemEvent {
        kind: kind.to_string(),
        actor: actor.to_string(),
        text,
        created_at: None,
    });
    patch.event = logged;
    let (item, event) = state
        .store
        .update_bot_item(&item.id, patch)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| ApiError::not_found("item_not_found", "item not found".to_string()))?;
    note_changed(&state, &bot, Some(&item.id)).await;
    Ok(Json(BotItemResponse {
        item: item_dto(&item),
        event: event.as_ref().map(event_dto),
    }))
}

/// `POST /api/v1/bots/{botId}/items/{itemId}/ask`: the bot puts the item to
/// its owner. Bot only (403 `bot_only`).
async fn ask_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
    body: Result<Json<BotItemAskRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let item = require_item(&state, &bot, &item_id).await?;
    if actor_of(&caller, &bot, req.from_session_id.as_deref())? != "bot" {
        return Err(ApiError::forbidden(
            "bot_only",
            "only the bot's home chat may ask",
        ));
    }
    if bot.state != "active" {
        return Err(ApiError::forbidden(
            "bot_not_active",
            format!("a {} bot cannot put items to its owner", bot.state),
        ));
    }
    if item.status == "done" || item.status == "canceled" {
        return Err(ApiError::conflict(
            "item_closed",
            "a closed item cannot be asked about",
        ));
    }
    let question = req.question.trim();
    if question.is_empty() || question.chars().count() > QUESTION_MAX_CHARS {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("a question is 1 to {QUESTION_MAX_CHARS} characters"),
        ));
    }
    let mut options: Vec<Value> = Vec::new();
    if let Some(list) = req.options.as_ref() {
        if list.len() > MAX_OPTIONS {
            return Err(ApiError::bad_request(
                "invalid_request",
                format!("at most {MAX_OPTIONS} options"),
            ));
        }
        for option in list {
            let label = option.label.trim();
            if label.is_empty() || label.chars().count() > OPTION_MAX_CHARS {
                return Err(ApiError::bad_request(
                    "invalid_request",
                    format!("an option is 1 to {OPTION_MAX_CHARS} characters"),
                ));
            }
            options.push(json!({ "label": label }));
        }
    }
    let mut ask = json!({ "question": question });
    if !options.is_empty() {
        ask["options"] = Value::Array(options);
    }
    if let Some(index) = req.recommended {
        if index < 0 || index as usize >= ask["options"].as_array().map(Vec::len).unwrap_or(0) {
            return Err(ApiError::bad_request(
                "invalid_request",
                "recommended is an index into options".to_string(),
            ));
        }
        ask["recommended"] = json!(index);
    }
    let mut patch = BotItemPatch {
        status: Some("needs_you".to_string()),
        ask: Some(Some(ask)),
        snoozed_until: Some(None),
        event: Some(NewBotItemEvent {
            kind: "ask".to_string(),
            actor: "bot".to_string(),
            text: question.to_string(),
            created_at: None,
        }),
        ..Default::default()
    };
    // The background goes with the question, so the owner sees both.
    if let Some(detail) = req.detail.as_deref() {
        patch.detail = Some(validate_detail(detail)?);
    }
    let (item, event) = state
        .store
        .update_bot_item(&item.id, patch)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| ApiError::not_found("item_not_found", "item not found".to_string()))?;
    note_changed(&state, &bot, Some(&item.id)).await;
    Ok(Json(BotItemResponse {
        item: item_dto(&item),
        event: event.as_ref().map(event_dto),
    }))
}

/// `POST /api/v1/bots/{botId}/items/{itemId}/comments` -> `{item, event}`.
/// An owner's answer takes the item out of "needs you" or "waiting", and is
/// relayed into the home chat as a new message — even to a paused bot.
async fn comment_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
    body: Result<Json<BotItemCommentRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let item = require_item(&state, &bot, &item_id).await?;
    let actor = actor_of(&caller, &bot, req.from_session_id.as_deref())?;
    let text = req.text.trim();
    if text.is_empty() || text.chars().count() > COMMENT_MAX_CHARS {
        return Err(ApiError::bad_request(
            "invalid_request",
            format!("a comment is 1 to {COMMENT_MAX_CHARS} characters"),
        ));
    }
    if item.status == "done" || item.status == "canceled" {
        return Err(ApiError::conflict(
            "item_closed",
            "a closed item cannot be commented on",
        ));
    }
    let answered = actor == "user" && item.ask.is_some();
    let reopened = actor == "user" && matches!(item.status.as_str(), "needs_you" | "waiting");
    let question = item
        .ask
        .as_ref()
        .and_then(|ask| ask.get("question"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let patch = BotItemPatch {
        status: reopened.then(|| "working".to_string()),
        ask: (answered || reopened).then(|| None),
        snoozed_until: reopened.then_some(None),
        event: Some(NewBotItemEvent {
            kind: (answered || reopened)
                .then_some("answered")
                .unwrap_or("comment")
                .to_string(),
            actor: actor.to_string(),
            text: text.to_string(),
            created_at: None,
        }),
        ..Default::default()
    };
    let (item, event) = state
        .store
        .update_bot_item(&item.id, patch)
        .await
        .map_err(ApiError::from_store)?
        .ok_or_else(|| ApiError::not_found("item_not_found", "item not found".to_string()))?;
    note_changed(&state, &bot, Some(&item.id)).await;

    // What the owner said goes into the home chat, where it wakes the bot.
    if actor == "user"
        && let (Some(home), Some(event)) = (bot.home_chat_session_id.as_deref(), event.as_ref())
    {
        let message = format!(
            "[berry item #{} {}] Your owner commented.{}\n{}\n{}",
            item.number,
            serde_json::to_string(&item.title).unwrap_or_else(|_| format!("{:?}", item.title)),
            if reopened {
                " The item is back to \"working\"."
            } else {
                ""
            },
            question
                .as_deref()
                .map(|question| format!(
                    "This answers your question: {}\n",
                    serde_json::to_string(question).unwrap_or_default()
                ))
                .unwrap_or_default(),
            berry_protocol::bots::fence_quoted_text(text),
        );
        if let Err(err) = dispatch_prompt(
            &state,
            &Caller::Admin,
            home,
            &message,
            None,
            Some(&format!("{COMMENT_PREFIX}{}", event.id)),
            &[],
        )
        .await
        {
            tracing::warn!(error = %err, item_id = %item.id, "an owner's comment could not be relayed into the home chat");
        }
    }
    Ok(Json(BotItemResponse {
        item: item_dto(&item),
        event: event.as_ref().map(event_dto),
    }))
}

/// `GET /api/v1/bots/{botId}/items/{itemId}/events` -> `{events}`, the latest
/// [`berry_store::BOT_ITEM_EVENTS_LIMIT`], oldest first.
async fn item_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
) -> Result<Json<BotItemEventsResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let item = require_item(&state, &bot, &item_id).await?;
    let events = state
        .store
        .list_bot_item_events(&item.id)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(BotItemEventsResponse {
        events: events.iter().map(event_dto).collect(),
    }))
}

/// `GET /api/v1/bots/{botId}/needs-you` -> `{entries}`: the requests its
/// sessions wait on, then the bot's questions — a snoozed one not until its
/// time.
async fn needs_you(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<NeedsYouResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let now = crate::state::now_ms();
    let mut entries: Vec<NeedsYouEntryDto> = Vec::new();
    let mut watch: Vec<String> = worker_sessions(&state, &bot).await?;
    if let Some(home) = bot.home_chat_session_id.as_deref() {
        watch.insert(0, home.to_string());
    }
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for session_id in &watch {
        for (request_id, tool, _) in pending_requests(&state, session_id).await {
            if seen.insert(format!("{session_id}:{request_id}")) {
                entries.push(NeedsYouEntryDto::Request {
                    session_id: session_id.clone(),
                    request_id,
                    tool,
                    created_at: None,
                });
            }
        }
    }
    let items = state
        .store
        .list_bot_items(&bot.id)
        .await
        .map_err(ApiError::from_store)?;
    for item in items
        .iter()
        .filter(|item| item.status == "needs_you")
        .filter(|item| item.snoozed_until.is_none_or(|until| until <= now))
    {
        let Some(ask) = item.ask.as_ref().and_then(ask_dto) else {
            continue;
        };
        entries.push(NeedsYouEntryDto::Question {
            item_id: item.id.clone(),
            number: item.number,
            title: item.title.clone(),
            ask,
            worker_session_id: item.worker_session_id.clone(),
            updated_at: item.updated_at,
        });
    }
    Ok(Json(NeedsYouResponse { entries }))
}

/// `GET /api/v1/bots/{botId}/workers` -> `{workers}`.
async fn workers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<BotWorkersResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let bot = require_bot(&state, &caller, &bot_id).await?;
    let items = state
        .store
        .list_bot_items(&bot.id)
        .await
        .map_err(ApiError::from_store)?;
    let mut workers: Vec<BotWorkerDto> = Vec::new();
    for session_id in worker_sessions(&state, &bot).await? {
        let Ok(Some(session)) = state.store.get_session(&session_id).await else {
            continue;
        };
        let number = items
            .iter()
            .filter(|item| {
                OPEN_STATUSES.contains(&item.status.as_str())
                    && item.worker_session_id.as_deref() == Some(session_id.as_str())
            })
            .map(|item| item.number)
            .min();
        let requests = pending_requests(&state, &session_id).await.len() as i64;
        workers.push(BotWorkerDto {
            name: session.title.clone(),
            active: session.status == "active",
            thinking: crate::queue::active_turn(&state, &session_id)
                .await
                .is_some(),
            pending_requests: requests,
            item_number: number,
            session_id,
        });
    }
    Ok(Json(BotWorkersResponse { workers }))
}
