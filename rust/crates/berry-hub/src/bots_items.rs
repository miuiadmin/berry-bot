//! Bot item CRUD, comments, needs-you queue, and worker-session HTTP
//! handlers extracted from `bots.rs` (graduating `bots.rs` < 1,500 lines).

use std::collections::BTreeSet;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use berry_protocol::{
    BotItemAskRequest, BotItemCommentRequest, BotItemEventsResponse, BotItemListResponse,
    BotItemResponse, BotWorkerDto, BotWorkersResponse, CreateBotItemRequest, NeedsYouEntryDto,
    NeedsYouResponse, UpdateBotItemRequest,
};
use berry_store::{BotItemPatch, BotItemRow, BotRow, NewBotItem, NewBotItemEvent};
use serde_json::{Value, json};

use crate::auth::Caller;
use crate::bots::{
    COMMENT_MAX_CHARS, COMMENT_PREFIX, DETAIL_MAX_CHARS, MAX_ITEMS, MAX_OPTIONS, OPEN_STATUSES,
    OPTION_MAX_CHARS, QUESTION_MAX_CHARS, TITLE_MAX_CHARS, actor_of, ask_dto, event_dto, item_dto,
    note_changed, require_bot, require_item, worker_sessions,
};
use crate::error::ApiError;
use crate::http::{dispatch_prompt, require_bot_or_human};
use crate::queue::pending_requests;
use crate::state::AppState;

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

/// `GET /api/v1/bots/{botId}/items` -> `{items}`, oldest first.
pub(crate) async fn list_items(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<BotItemListResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
pub(crate) async fn create_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
    body: Result<Json<CreateBotItemRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
pub(crate) async fn update_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
    body: Result<Json<UpdateBotItemRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
        if let Some(worker) = worker.as_deref() {
            require_worker(&state, &bot, worker).await?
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
pub(crate) async fn ask_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
    body: Result<Json<BotItemAskRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
pub(crate) async fn comment_item(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
    body: Result<Json<BotItemCommentRequest>, JsonRejection>,
) -> Result<Json<BotItemResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
        ask: (answered || reopened).then_some(None),
        snoozed_until: reopened.then_some(None),
        event: Some(NewBotItemEvent {
            kind: if answered || reopened {
                "answered"
            } else {
                "comment"
            }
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
pub(crate) async fn item_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((bot_id, item_id)): Path<(String, String)>,
) -> Result<Json<BotItemEventsResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
pub(crate) async fn needs_you(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<NeedsYouResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
pub(crate) async fn workers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(bot_id): Path<String>,
) -> Result<Json<BotWorkersResponse>, ApiError> {
    let caller = require_bot_or_human(&state, &headers).await?;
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
