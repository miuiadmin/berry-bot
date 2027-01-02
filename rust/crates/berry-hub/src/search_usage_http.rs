//! Search & usage summary HTTP endpoints (`GET /api/v1/search`,
//! `GET /api/v1/sessions/{id}/messages/search`, `GET /api/v1/usage`)
//! extracted from `http.rs` under Berry 2.0 monolith decomposition.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::{Json, Router};
use berry_store::{MessageSearchHit, SessionRow, UsageFilter};

use crate::error::ApiError;
use crate::http::{effective_namespace, fetch_session_for_caller, require_client};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(berry_tools::routes::SEARCH, axum::routing::get(search))
        .route(
            "/api/v1/sessions/{id}/messages/search",
            axum::routing::get(search_session_messages),
        )
        .route("/api/v1/usage", axum::routing::get(usage_summary))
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
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let q = parse_search_query(&query)?;
    let limit = parse_search_limit(&query);
    let offset = query
        .get("offset")
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    let namespace = caller.namespace().map(str::to_string);

    let session_filter = query
        .get("sessionId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if let Some(session_id) = session_filter {
        let _session = fetch_session_for_caller(&state, &caller, session_id).await?;
        let (hits, has_more) = state
            .store
            .search_messages_paged(&q, Some(session_id), namespace.as_deref(), limit, offset)
            .await
            .map_err(ApiError::from_store)?;
        return Ok(Json(serde_json::json!({
            "sessions": Vec::<berry_protocol::SessionDto>::new(),
            "messages": hits.iter().map(MessageSearchHit::to_dto).collect::<Vec<_>>(),
            "hasMore": has_more,
            "offset": offset,
        })));
    }

    let sessions = state
        .store
        .search_sessions(&q, namespace.as_deref(), limit)
        .await
        .map_err(ApiError::from_store)?;
    let (hits, has_more) = state
        .store
        .search_messages_paged(&q, None, namespace.as_deref(), limit, offset)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(serde_json::json!({
        "sessions": sessions.iter().map(SessionRow::to_dto).collect::<Vec<_>>(),
        "messages": hits.iter().map(MessageSearchHit::to_dto).collect::<Vec<_>>(),
        "hasMore": has_more,
        "offset": offset,
    })))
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
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let _session = fetch_session_for_caller(&state, &caller, &id).await?;
    let q = parse_search_query(&query)?;
    let limit = parse_search_limit(&query);
    let offset = query
        .get("offset")
        .and_then(|v| v.trim().parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    let namespace = caller.namespace().map(str::to_string);
    let (hits, has_more) = state
        .store
        .search_messages_paged(&q, Some(&id), namespace.as_deref(), limit, offset)
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(serde_json::json!({
        "sessions": Vec::<berry_protocol::SessionDto>::new(),
        "messages": hits.iter().map(MessageSearchHit::to_dto).collect::<Vec<_>>(),
        "hasMore": has_more,
        "offset": offset,
    })))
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
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let mut from_ms = parse_usage_time(&query, "from")?;
    let to_ms = parse_usage_time(&query, "to")?;
    if from_ms.is_none()
        && let Some(range) = query.get("range").map(|s| s.trim())
    {
        let now = crate::state::now_ms();
        let day = 24_i64 * 60 * 60 * 1000;
        from_ms = match range {
            "7d" => Some(now - 7 * day),
            "30d" => Some(now - 30 * day),
            "all" => None,
            _ => None,
        };
    }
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
    let mut body = serde_json::to_value(summary.to_dto()).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = body.as_object_mut() {
        obj.insert("sessions".to_string(), serde_json::json!(summary.sessions));
        obj.insert("requests".to_string(), serde_json::json!(summary.events));
        obj.insert("byAgent".to_string(), serde_json::json!(summary.by_agent));
        obj.insert("daily".to_string(), serde_json::json!(summary.daily));
    }
    Ok(Json(body))
}
