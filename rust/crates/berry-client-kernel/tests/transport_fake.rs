//! Transport-layer tests against an in-process fake hub (axum): verifies the
//! exact REST paths/bodies/headers, error mapping (409 runner_unavailable),
//! WS frame flow and the `BerryClient` read loop. No MySQL / real hub needed.

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use berry_client_kernel::rest::{SessionListPage, SessionListQuery};
use berry_client_kernel::*;
use berry_protocol::{
    AttachmentRef, BerryEvent, CreateSessionRequest, EventBatchKind, EventCursor,
    GoalCommandRequest, HubHello, PatchSessionRequest, PlanResponseRequest, SessionDto,
    SetSessionModeRequest,
};
use serde_json::{Value, json};

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    uri: String,
    auth: Option<String>,
    last_event_id: Option<String>,
    body: String,
}

#[derive(Default)]
struct FakeHubState {
    requests: Mutex<Vec<RecordedRequest>>,
    ws_connections: AtomicUsize,
    ws_hellos: AtomicUsize,
    ws_subscribes: Mutex<Vec<(String, Value)>>,
    /// `notify_waiters()` makes the fake hub close every open WS socket.
    drop_now: tokio::sync::Notify,
    /// Sessions whose next N prompt requests fail with 409 runner_unavailable.
    prompt_fail_remaining: Mutex<HashMap<String, usize>>,
    /// Scenario sessions whose initial WS notice was already sent.
    ws_scenarios_seen: Mutex<HashSet<String>>,
    /// `client.subscribe {scope:"namespace"}` namespaces received on WS.
    ws_scope_subscribes: Mutex<Vec<Option<String>>>,
    /// `client.visibility` values received on WS.
    ws_visibility: Mutex<Vec<bool>>,
}

impl FakeHubState {
    fn record(&self, method: &str, uri: &Uri, headers: &HeaderMap, body: &str) {
        let auth = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        let last_event_id = headers
            .get("last-event-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        self.requests.lock().unwrap().push(RecordedRequest {
            method: method.to_string(),
            uri: uri.to_string(),
            auth,
            last_event_id,
            body: body.to_string(),
        });
    }

    fn last(&self) -> RecordedRequest {
        self.requests
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("a request was recorded")
    }

    fn requests_matching(&self, method: &str, uri_suffix: &str) -> Vec<RecordedRequest> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.method == method && r.uri.ends_with(uri_suffix))
            .cloned()
            .collect()
    }

    fn fail_prompts(&self, session_id: &str, times: usize) {
        self.prompt_fail_remaining
            .lock()
            .unwrap()
            .insert(session_id.to_string(), times);
    }

    fn subscribes(&self) -> Vec<(String, Value)> {
        self.ws_subscribes.lock().unwrap().clone()
    }

    fn drop_open_ws(&self) {
        self.drop_now.notify_waiters();
    }
}

fn session_dto(id: &str, title: Option<String>) -> Value {
    json!({
        "id": id,
        "namespace": "default",
        "machineId": "m1",
        "agent": "mock",
        "model": "glm-5.4",
        "status": "idle",
        "title": title,
        "epoch": 2,
        "lastSeq": 5,
        "createdAt": 10,
        "updatedAt": 20
    })
}

fn sample_event_value(session: &str, event_id: &str, epoch: i64, seq: i64) -> Value {
    json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": epoch,
        "seq": seq,
        "timestamp": 1_000 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "origin": "live",
        "payload": {
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": 0,
            "delta": "hello"
        }
    })
}

fn sample_event_delta(
    session: &str,
    event_id: &str,
    epoch: i64,
    seq: i64,
    offset: u64,
    delta: &str,
) -> Value {
    json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": epoch,
        "seq": seq,
        "timestamp": 1_000 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "origin": "live",
        "payload": {
            "type": "message.delta",
            "stream": {"streamId": "s1", "kind": "text"},
            "offset": offset,
            "delta": delta
        }
    })
}

fn sample_tool_started(session: &str, event_id: &str, epoch: i64, seq: i64) -> Value {
    json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": epoch,
        "seq": seq,
        "timestamp": 2_000 + seq,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "origin": "live",
        "payload": {
            "type": "tool.started",
            "tool": {"callId": "call_1", "name": "Read", "title": "Read file"}
        }
    })
}

fn error_json(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"error": {"code": code, "message": message}})),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// REST handlers (mirror berry-hub/src/http.rs shapes)
// ---------------------------------------------------------------------------

async fn health(
    State(state): State<Arc<FakeHubState>>,
    uri: Uri,
    headers: HeaderMap,
) -> Json<Value> {
    state.record("GET", &uri, &headers, "");
    Json(json!({
        "status": "ok",
        "version": "fake-hub",
        "protocolVersion": 1,
        "apiVersion": 1,
        "dbOk": true
    }))
}

async fn create_session(
    State(state): State<Arc<FakeHubState>>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    match parsed.get("agent").and_then(Value::as_str) {
        Some("unavailable") => {
            return error_json(
                StatusCode::CONFLICT,
                "runner_unavailable",
                "no online runner for machine",
            );
        }
        Some("bad-request") => {
            return error_json(
                StatusCode::BAD_REQUEST,
                "invalid_request",
                "invalid agent value",
            );
        }
        _ => {}
    }
    let mut dto = session_dto("sess_new", None);
    dto["cwd"] = parsed.get("cwd").cloned().unwrap_or(Value::Null);
    dto["agent"] = parsed.get("agent").cloned().unwrap_or(Value::Null);
    dto["machineId"] = parsed.get("machineId").cloned().unwrap_or(Value::Null);
    dto["tag"] = parsed.get("tag").cloned().unwrap_or(Value::Null);
    dto["model"] = parsed.get("model").cloned().unwrap_or(Value::Null);
    Json(json!({"session": dto})).into_response()
}

async fn list_machines(
    State(state): State<Arc<FakeHubState>>,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    state.record("GET", &uri, &headers, "");
    if query.get("namespace").map(String::as_str) == Some("forbidden") {
        return error_json(
            StatusCode::FORBIDDEN,
            "namespace_forbidden",
            "cannot list machines in namespace forbidden",
        );
    }
    Json(json!({
        "machines": [
            {
                "id": "m_online",
                "namespace": "default",
                "name": "mac-mini",
                "runnerVersion": "29.282-stack",
                "capabilities": {"terminal": true, "agents": ["claude", "codex"]},
                "onlineState": "online",
                "lastSeenAt": 1_710_000_000_000i64,
                "createdAt": 1_700_000_000_000i64,
                "updatedAt": 1_710_000_000_000i64,
                "health": {
                    "collectedAt": 1_710_000_000_000i64,
                    "cpuCount": 8,
                    "load1m": 2.4,
                    "cpuPercent": 18.0,
                    "memoryPercent": 64.0,
                    "uptimeSeconds": 6540.0,
                    "diskTotalBytes": 200000000000u64,
                    "diskUsedBytes": 150000000000u64,
                    "diskAvailableBytes": 50000000000u64
                },
                "runnerBuild": {
                    "id": "build_1",
                    "platform": "darwin",
                    "version": "0.2.87",
                    "sha256": "abc123"
                },
                "metadata": {"host": "workstation.local", "platform": "darwin", "happyCliVersion": "1.0.0"},
                "draining": true,
                "drainingUntil": 1_710_000_030_000i64,
                "slot": "b",
                "generation": 2,
                "role": "active"
            },
            {
                "id": "m_offline",
                "namespace": "default",
                "name": null,
                "runnerVersion": null,
                "capabilities": null,
                "onlineState": "offline",
                "lastSeenAt": null,
                "createdAt": 1_700_000_000_000i64,
                "updatedAt": 1_700_000_000_001i64,
                "health": null
            }
        ]
    }))
    .into_response()
}

async fn list_sessions(
    State(state): State<Arc<FakeHubState>>,
    uri: Uri,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    state.record("GET", &uri, &headers, "");
    let etag = "\"sessions-v1\"";
    if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        == Some(etag)
    {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
    }
    let mut title = format!(
        "ns={};limit={}",
        query.get("namespace").cloned().unwrap_or_default(),
        query.get("limit").cloned().unwrap_or_default()
    );
    if let Some(archived) = query.get("archived") {
        title.push_str(&format!(";archived={archived}"));
    }
    if let Some(pinned) = query.get("pinned") {
        title.push_str(&format!(";pinned={pinned}"));
    }
    (
        [(header::ETAG, etag)],
        Json(json!({
            "sessions": [session_dto("sess_1", Some(title))],
            "nextCursor": null
        })),
    )
        .into_response()
}

async fn get_session(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("GET", &uri, &headers, "");
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    Json(json!({"session": session_dto(&id, None)})).into_response()
}

async fn patch_session(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Json<Value> {
    state.record("PATCH", &uri, &headers, &body);
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let title = parsed
        .get("title")
        .and_then(Value::as_str)
        .map(str::to_string);
    Json(json!({"session": session_dto(&id, title)}))
}

async fn fork_session(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let new_id = parsed
        .get("newId")
        .and_then(Value::as_str)
        .unwrap_or("sess_forked");
    if new_id == "conflict" {
        return error_json(
            StatusCode::CONFLICT,
            "conflict",
            "session id already exists: conflict",
        );
    }
    let upto = parsed.get("uptoSeq").and_then(Value::as_i64).unwrap_or(5);
    if !(0..=5).contains(&upto) {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "upto_seq out of range",
        );
    }
    let mut dto = session_dto(new_id, None);
    dto["epoch"] = json!(0);
    dto["lastSeq"] = json!(upto);
    dto["tag"] = parsed
        .get("tag")
        .and_then(Value::as_str)
        .map(|tag| json!(tag))
        .unwrap_or_else(|| json!("forked-tag"));
    dto["metadata"] = json!({"forkedFrom": id, "forkedAtSeq": upto});
    Json(json!({"session": dto})).into_response()
}

async fn rewind_session(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    if id == "busy" {
        return error_json(
            StatusCode::CONFLICT,
            "turn_active",
            "session busy has an active turn",
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let Some(to_seq) = parsed.get("toSeq").and_then(Value::as_i64) else {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "missing field toSeq",
        );
    };
    if !(0..=5).contains(&to_seq) {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "to_seq out of range",
        );
    }
    let mut dto = session_dto(&id, None);
    dto["epoch"] = json!(3);
    dto["lastSeq"] = json!(0);
    Json(json!({"session": dto})).into_response()
}

async fn list_events(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
    headers: HeaderMap,
) -> Json<Value> {
    state.record("GET", &uri, &headers, "");
    let after = query.get("after").cloned().unwrap_or_default();
    if after == "9:9" {
        return Json(json!({
            "kind": "snapshot_required",
            "events": [],
            "nextCursor": null,
            "hasMore": false,
            "reason": "epoch_changed"
        }));
    }
    Json(json!({
        "kind": "events",
        "events": [sample_event_value(&id, "evt_ev_1", 1, 1)],
        "nextCursor": {"epoch": 1, "seq": 1},
        "hasMore": false
    }))
}

async fn list_messages(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Json<Value> {
    state.record("GET", &uri, &headers, "");
    Json(json!({
        "messages": [{
            "id": "msg_1",
            "sessionId": id,
            "seq": 7,
            "localId": "cm_1",
            "role": "user",
            "content": {"type": "text", "text": "hi"},
            "createdAt": 10,
            "invokedAt": null,
            "deliveryState": "delivered"
        }]
    }))
}

async fn prompt(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if id == "no-runner" {
        return error_json(
            StatusCode::CONFLICT,
            "runner_unavailable",
            "no online runner for machine m1",
        );
    }
    {
        let mut remaining = state.prompt_fail_remaining.lock().unwrap();
        if let Some(count) = remaining.get_mut(&id)
            && *count > 0
        {
            *count -= 1;
            return error_json(
                StatusCode::CONFLICT,
                "runner_unavailable",
                "no online runner for machine m1",
            );
        }
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let command_id = parsed
        .get("commandId")
        .and_then(Value::as_str)
        .unwrap_or("cmd_generated");
    let state = if id.starts_with("sess_queued") {
        "queued"
    } else {
        "dispatched"
    };
    (
        StatusCode::ACCEPTED,
        Json(json!({"commandId": command_id, "state": state})),
    )
        .into_response()
}

async fn respond_permission(
    State(state): State<Arc<FakeHubState>>,
    Path((id, _request_id)): Path<(String, String)>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if id == "no-runner" {
        return error_json(
            StatusCode::CONFLICT,
            "runner_unavailable",
            "no online runner for machine m1",
        );
    }
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let command_id = parsed
        .get("commandId")
        .and_then(Value::as_str)
        .unwrap_or("cmd_perm_generated");
    (
        StatusCode::ACCEPTED,
        Json(json!({"commandId": command_id, "state": "dispatched"})),
    )
        .into_response()
}

async fn respond_question(
    State(state): State<Arc<FakeHubState>>,
    Path((id, _request_id)): Path<(String, String)>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if id == "no-runner" {
        return error_json(
            StatusCode::CONFLICT,
            "runner_unavailable",
            "no online runner for machine m1",
        );
    }
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let command_id = parsed
        .get("commandId")
        .and_then(Value::as_str)
        .unwrap_or("cmd_question_generated");
    (
        StatusCode::ACCEPTED,
        Json(json!({"commandId": command_id, "state": "dispatched"})),
    )
        .into_response()
}

async fn stream_events(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("GET", &uri, &headers, "");
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let events: Vec<Result<SseEvent, Infallible>> = if id == "sess_sse_snap" {
        vec![Ok(SseEvent::default()
            .event("snapshot-required")
            .id("1:0")
            .data(
                json!({"sessionId": id, "reason": "cursor_out_of_range"}).to_string(),
            ))]
    } else {
        vec![
            Ok(SseEvent::default()
                .event("berry-event")
                .id("1:1")
                .data(sample_event_delta(&id, "evt_sse_1", 1, 1, 0, "hello").to_string())),
            Ok(SseEvent::default()
                .event("berry-event")
                .id("1:2")
                .data(sample_event_delta(&id, "evt_sse_2", 1, 2, 5, " world").to_string())),
        ]
    };
    Sse::new(futures_util::stream::iter(events)).into_response()
}

async fn cancel(
    State(state): State<Arc<FakeHubState>>,
    Path(_id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> (StatusCode, Json<Value>) {
    state.record("POST", &uri, &headers, &body);
    (
        StatusCode::ACCEPTED,
        Json(json!({"commandId": "cmd_cancel", "state": "dispatched"})),
    )
}

// ---------------------------------------------------------------------------
// Search / catalog / devices / queue / snapshot handlers
// ---------------------------------------------------------------------------

async fn search(
    State(state): State<Arc<FakeHubState>>,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("GET", &uri, &headers, "");
    let q = query.get("q").cloned().unwrap_or_default();
    if q.trim().is_empty() {
        return error_json(StatusCode::BAD_REQUEST, "invalid_query", "q is required");
    }
    let session_id = query
        .get("sessionId")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if session_id.as_deref() == Some("missing") {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let limit = query
        .get("limit")
        .cloned()
        .unwrap_or_else(|| "20".to_string());
    let (sessions, message_session) = match session_id.as_deref() {
        Some(id) => (Vec::new(), id.to_string()),
        None => (
            vec![session_dto(
                "sess_hit",
                Some(format!("q={q};limit={limit}")),
            )],
            "sess_hit".to_string(),
        ),
    };
    Json(json!({
        "sessions": sessions,
        "messages": [{
            "sessionId": message_session,
            "messageId": "msg_hit",
            "seq": 7,
            "role": "user",
            "snippet": format!("...{q}..."),
            "createdAt": 123,
            "sessionTag": "tag-a",
            "sessionTitle": "Hit title"
        }]
    }))
    .into_response()
}

async fn search_session_messages(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("GET", &uri, &headers, "");
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let q = query.get("q").cloned().unwrap_or_default();
    if q.trim().is_empty() {
        return error_json(StatusCode::BAD_REQUEST, "invalid_query", "q is required");
    }
    let limit = query
        .get("limit")
        .cloned()
        .unwrap_or_else(|| "20".to_string());
    Json(json!({
        "sessions": [],
        "messages": [{
            "sessionId": id,
            "messageId": "msg_s_hit",
            "seq": 3,
            "role": "assistant",
            "snippet": format!("limit={limit}:{q}"),
            "createdAt": 456
        }]
    }))
    .into_response()
}

async fn list_models(
    State(state): State<Arc<FakeHubState>>,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
    headers: HeaderMap,
) -> Json<Value> {
    state.record("GET", &uri, &headers, "");
    let agent = query
        .get("agent")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let opus = json!({
        "id": "opus",
        "name": "Opus",
        "provider": "anthropic",
        "group": "claude",
        "description": "Claude Opus alias",
        "contextWindow": 1_000_000,
        "maxOutputTokens": 64_000,
        "reasoningEffortOptions": ["low", "medium"],
        "defaultReasoningEffort": "max",
        "supportsVision": true,
        "agents": ["claude"],
        "tags": ["builtin"],
        "deprecated": false
    });
    let generic = json!({"id": "generic", "name": "Generic"});
    let models = match agent.as_deref() {
        None | Some("claude") => vec![opus, generic],
        Some("codex") => vec![generic],
        _ => Vec::new(),
    };
    Json(json!({
        "models": models,
        "source": "builtin",
        "updatedAt": 1_710_000_000_000i64
    }))
}

async fn usage_summary(
    State(state): State<Arc<FakeHubState>>,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("GET", &uri, &headers, "");
    let mut parsed_times = [None::<i64>; 2];
    for (idx, key) in ["from", "to"].into_iter().enumerate() {
        if let Some(raw) = query.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()) {
            match raw.parse::<i64>() {
                Ok(value) => parsed_times[idx] = Some(value),
                Err(_) => {
                    return error_json(
                        StatusCode::BAD_REQUEST,
                        "invalid_query",
                        &format!("{key} must be an integer epoch milliseconds"),
                    );
                }
            }
        }
    }
    if let (Some(from), Some(to)) = (parsed_times[0], parsed_times[1])
        && from > to
    {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_query",
            "from must be less than or equal to to",
        );
    }
    let session_id = query
        .get("sessionId")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    if session_id == Some("missing") {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    Json(json!({
        "inputTokens": 130,
        "outputTokens": 85,
        "cacheReadTokens": 5,
        "cacheCreationTokens": 3,
        "thoughtTokens": 10,
        "totalTokens": 225,
        "events": 3,
        "firstTimestamp": 1000,
        "lastTimestamp": 2000,
        "byModel": [
            {
                "model": "glm-5.3-flash",
                "inputTokens": 10,
                "outputTokens": 5,
                "cacheReadTokens": 0,
                "cacheCreationTokens": 0,
                "thoughtTokens": 0,
                "totalTokens": 15,
                "events": 1
            },
            {
                "model": "glm-5.4",
                "inputTokens": 120,
                "outputTokens": 80,
                "cacheReadTokens": 5,
                "cacheCreationTokens": 3,
                "thoughtTokens": 10,
                "totalTokens": 210,
                "events": 2
            }
        ]
    }))
    .into_response()
}

async fn list_devices(
    State(state): State<Arc<FakeHubState>>,
    uri: Uri,
    headers: HeaderMap,
) -> Json<Value> {
    state.record("GET", &uri, &headers, "");
    Json(json!({
        "devices": [{
            "id": "dev_1",
            "userId": "usr_1",
            "platform": "ios",
            "pushToken": "tok-1",
            "deviceId": "phone-1",
            "createdAt": 100,
            "updatedAt": 200
        }]
    }))
}

async fn register_device(
    State(state): State<Arc<FakeHubState>>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let platform = parsed
        .get("platform")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let push_token = parsed
        .get("pushToken")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if platform.is_empty() || push_token.is_empty() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_device",
            "platform and pushToken are required",
        );
    }
    let device_id = parsed
        .get("deviceId")
        .and_then(Value::as_str)
        .map(str::to_string);
    Json(json!({
        "device": {
            "id": "dev_new",
            "userId": null,
            "platform": platform,
            "pushToken": push_token,
            "deviceId": device_id,
            "createdAt": 1_000,
            "updatedAt": 2_000
        }
    }))
    .into_response()
}

async fn delete_device(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("DELETE", &uri, &headers, "");
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "device_not_found",
            "device missing not found",
        );
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn get_queue(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("GET", &uri, &headers, "");
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    if id == "sess_empty_queue" {
        return Json(json!({"items": []})).into_response();
    }
    Json(json!({
        "items": [{
            "clientMessageId": "cm_q1",
            "commandId": "cmd_q1",
            "prompt": "queued prompt",
            "enqueuedAt": 500
        }]
    }))
    .into_response()
}

async fn queue_action(
    state: &Arc<FakeHubState>,
    uri: &Uri,
    headers: &HeaderMap,
    body: &str,
    action: &str,
    id: &str,
    client_message_id: &str,
) -> Response {
    state.record("POST", uri, headers, body);
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    if id == "no-runner" {
        return error_json(
            StatusCode::CONFLICT,
            "runner_unavailable",
            "no online runner for machine m1",
        );
    }
    if client_message_id == "cm_done" {
        return error_json(
            StatusCode::CONFLICT,
            "not_queued",
            "prompt cm_done is not queued",
        );
    }
    if client_message_id == "cm_unknown" {
        return error_json(
            StatusCode::NOT_FOUND,
            "queued_prompt_not_found",
            "queued prompt cm_unknown not found",
        );
    }
    Json(json!({
        "clientMessageId": client_message_id,
        "state": action
    }))
    .into_response()
}

async fn cancel_queued(
    State(state): State<Arc<FakeHubState>>,
    Path((id, client_message_id)): Path<(String, String)>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    queue_action(
        &state,
        &uri,
        &headers,
        &body,
        "cancelled",
        &id,
        &client_message_id,
    )
    .await
}

async fn steer_queued(
    State(state): State<Arc<FakeHubState>>,
    Path((id, client_message_id)): Path<(String, String)>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    queue_action(
        &state,
        &uri,
        &headers,
        &body,
        "steered",
        &id,
        &client_message_id,
    )
    .await
}

fn snapshot_with_state_session(id: &str, limit: &str) -> Value {
    let mut dto = session_dto(id, Some(format!("limit={limit}")));
    dto["permissionMode"] = json!("acceptEdits");
    dto["interactionMode"] = json!("default");
    dto
}

fn snapshot_state_json(id: &str) -> Value {
    json!({
        "state": "running",
        "mode": {"mode": null, "permissionMode": "acceptEdits", "interactionMode": "default"},
        "goal": {"goalId": "g_snap", "objective": "ship B6f", "status": "active", "tokensUsed": 120, "tokenBudget": 1000},
        "goalCommands": [
            {"action": "set", "objective": "ship B6f", "executedLocally": false, "timestamp": 100, "seq": 1, "eventId": "evt_gc1"}
        ],
        "plan": {"planId": "p_snap", "kind": "proposed_plan", "status": "proposed", "markdown": "# Plan"},
        "workflows": [{"workflowId": "wf_snap", "name": "flow", "status": "running"}],
        "background": [{"taskId": "bt_snap", "kind": "command", "status": "waiting", "label": "sleep", "awaited": true, "needsUserAction": true}],
        "subagents": [{"agentId": "sa_snap", "status": "running", "parentAgentId": "root"}],
        "pendingPermissions": [{"requestId": "perm_snap", "title": "Allow?"}],
        "questions": [{"requestId": "q_snap", "prompt": "Pick"}],
        "usage": {"inputTokens": 10, "outputTokens": 5, "model": "glm-5.4"},
        "usageRoundSummaries": [{"round": 1}],
        "rateLimit": {"remaining": 42},
        "activeTurn": {"turnId": "turn_2", "status": "running"},
        "turns": [{"turnId": "turn_1", "outcome": "completed"}],
        "errors": [{"error": {"id": "e_snap", "kind": "provider_error", "message": "oops"}, "resolved": false}],
        "notices": [{"id": "n_snap", "severity": "warning", "title": "Heads up"}],
        "compactions": [{"id": "c_snap", "status": "completed", "summary": "condensed"}],
        "prompts": [{"key": "cm_snap", "status": "queued", "text": "hello"}],
        "waiting": {"waiting": true, "reason": "approval", "sessionId": id},
        "tools": [{"callId": "call_snap", "name": "Read", "kind": "read", "status": "completed"}],
        "images": [{"imageId": "img_snap", "fileName": "a.png", "mimeType": "image/png"}],
        "diffs": [{"callId": "call_snap", "path": "a.rs", "diff": "+x"}]
    })
}

async fn get_snapshot(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    state.record("GET", &uri, &headers, "");
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let limit = query
        .get("limit")
        .cloned()
        .unwrap_or_else(|| "200".to_string());
    if id == "sess_snap_empty" {
        return Json(json!({
            "session": session_dto(&id, Some(format!("limit={limit}"))),
            "cursor": {"epoch": 4, "seq": 9},
            "recentEvents": []
        }))
        .into_response();
    }
    if id == "sess_snap_state" {
        return Json(json!({
            "session": snapshot_with_state_session(&id, &limit),
            "cursor": {"epoch": 2, "seq": 3},
            "recentEvents": [
                sample_event_delta(&id, "evt_snap_s1", 2, 1, 0, "hello"),
                sample_event_delta(&id, "evt_snap_s2", 2, 2, 5, " world"),
                sample_tool_started(&id, "evt_snap_s3", 2, 3),
            ],
            "state": snapshot_state_json(&id)
        }))
        .into_response();
    }
    Json(json!({
        "session": session_dto(&id, Some(format!("limit={limit}"))),
        "cursor": {"epoch": 2, "seq": 3},
        "recentEvents": [
            sample_tool_started(&id, "evt_snap_1", 2, 1),
            sample_event_delta(&id, "evt_snap_2", 2, 2, 0, "hello"),
            sample_event_delta(&id, "evt_snap_3", 2, 3, 5, " world")
        ]
    }))
    .into_response()
}

// --- B6h: mode / goal / plan response endpoints ---------------------------

fn require_bearer(headers: &HeaderMap) -> Option<Response> {
    match headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
    {
        Some(value) if value.starts_with("Bearer ") => None,
        _ => Some(error_json(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing or invalid bearer token",
        )),
    }
}

async fn set_session_mode(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if let Some(unauthorized) = require_bearer(&headers) {
        return unauthorized;
    }
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let permission_mode = parsed.get("permissionMode").and_then(Value::as_str);
    let interaction_mode = parsed.get("interactionMode").and_then(Value::as_str);
    if permission_mode.is_none() && interaction_mode.is_none() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "at least one of permissionMode or interactionMode is required",
        );
    }
    if permission_mode == Some("bogus") {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_permission_mode",
            "unknown permissionMode `bogus`",
        );
    }
    if interaction_mode == Some("bogus") {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_interaction_mode",
            "unknown interactionMode `bogus`",
        );
    }
    if id == "mismatch" {
        return error_json(
            StatusCode::CONFLICT,
            "machine_capability_mismatch",
            "machine m1 does not support permissionMode `yolo`",
        );
    }
    let mut dto = snapshot_with_state_session(&id, "200");
    if let Some(pm) = permission_mode {
        dto["permissionMode"] = json!(pm);
    }
    if let Some(im) = interaction_mode {
        dto["interactionMode"] = json!(im);
    }
    Json(json!({
        "session": dto,
        "mode": {"mode": null, "permissionMode": permission_mode, "interactionMode": interaction_mode},
        "dispatched": true,
        "commandId": parsed.get("commandId").and_then(Value::as_str).unwrap_or("cmd_mode")
    }))
    .into_response()
}

async fn goal_command(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if let Some(unauthorized) = require_bearer(&headers) {
        return unauthorized;
    }
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let command = parsed.get("command").and_then(Value::as_str).unwrap_or("");
    if command.is_empty() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "missing field command",
        );
    }
    if command == "set" && parsed.get("objective").and_then(Value::as_str).is_none() {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "objective is required for set",
        );
    }
    if id == "busy" {
        return error_json(
            StatusCode::CONFLICT,
            "turn_active",
            "session busy has an active turn",
        );
    }
    if id == "conflict" {
        return error_json(StatusCode::CONFLICT, "goal_conflict", "goal already exists");
    }
    if id == "no-goal" {
        return error_json(StatusCode::CONFLICT, "goal_not_found", "no active goal");
    }
    if id == "no-runner" {
        return error_json(
            StatusCode::CONFLICT,
            "runner_unavailable",
            "no online runner for session",
        );
    }
    let command_id = parsed
        .get("commandId")
        .and_then(Value::as_str)
        .unwrap_or("cmd_goal");
    if command == "show" {
        return Json(json!({
            "commandId": command_id,
            "command": "show",
            "state": "locally_executed",
            "goal": {"goalId": "g_snap", "objective": "ship B6f", "status": "active"},
            "eventIds": ["evt_show"]
        }))
        .into_response();
    }
    let goal = if command == "clear" {
        Value::Null
    } else {
        json!({
            "goalId": "g_snap",
            "objective": parsed.get("objective").and_then(Value::as_str).unwrap_or("ship B6f"),
            "status": if command == "pause" { "paused" } else { "active" },
            "tokenBudget": parsed.get("tokenBudget").cloned().unwrap_or(Value::Null)
        })
    };
    Json(json!({
        "commandId": command_id,
        "command": command,
        "state": "dispatched",
        "goal": goal,
        "eventIds": ["evt_goal"]
    }))
    .into_response()
}

async fn respond_plan(
    State(state): State<Arc<FakeHubState>>,
    Path(id): Path<String>,
    uri: Uri,
    headers: HeaderMap,
    body: String,
) -> Response {
    state.record("POST", &uri, &headers, &body);
    if let Some(unauthorized) = require_bearer(&headers) {
        return unauthorized;
    }
    if id == "missing" {
        return error_json(
            StatusCode::NOT_FOUND,
            "session_not_found",
            "session missing not found",
        );
    }
    let parsed: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let plan_id = parsed.get("planId").and_then(Value::as_str).unwrap_or("");
    let decision = parsed.get("decision").and_then(Value::as_str).unwrap_or("");
    if plan_id.is_empty() || !matches!(decision, "approve" | "reject") {
        return error_json(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "planId and decision (approve|reject) are required",
        );
    }
    if id == "stale" {
        return error_json(
            StatusCode::CONFLICT,
            "stale_plan",
            "no current plan to respond to",
        );
    }
    if id == "not-proposed" {
        return error_json(
            StatusCode::CONFLICT,
            "plan_not_proposed",
            "plan is a todo_list plan, not a proposed plan",
        );
    }
    if id == "resolved" {
        return error_json(
            StatusCode::CONFLICT,
            "plan_resolved",
            "plan was already approved",
        );
    }
    if id == "no-runner" {
        return error_json(
            StatusCode::CONFLICT,
            "runner_unavailable",
            "no online runner for session",
        );
    }
    let status = if decision == "approve" {
        "approved"
    } else {
        "rejected"
    };
    let command_id = parsed
        .get("commandId")
        .and_then(Value::as_str)
        .unwrap_or("cmd_plan");
    (
        StatusCode::ACCEPTED,
        Json(json!({
            "commandId": command_id,
            "planId": plan_id,
            "decision": decision,
            "state": "dispatched",
            "plan": {"planId": plan_id, "kind": "proposed_plan", "status": status},
            "eventIds": ["evt_plan_updated"]
        })),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// WS handler (mirror berry-hub/src/ws_client.rs frame shapes)
// ---------------------------------------------------------------------------

async fn ws_handler(State(state): State<Arc<FakeHubState>>, ws: WebSocketUpgrade) -> Response {
    ws.on_upgrade(move |socket| handle_ws(state, socket))
}

async fn ws_send(socket: &mut WebSocket, value: Value) -> Result<(), axum::Error> {
    socket.send(Message::Text(value.to_string().into())).await
}

async fn handle_ws(state: Arc<FakeHubState>, mut socket: WebSocket) {
    state.ws_connections.fetch_add(1, Ordering::SeqCst);
    loop {
        let next = tokio::select! {
            _ = state.drop_now.notified() => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            next = socket.recv() => next,
        };
        let Some(next) = next else { break };
        let Ok(message) = next else { break };
        let Message::Text(text) = message else {
            continue;
        };
        let frame: Value = match serde_json::from_str(text.as_str()) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let Some(method) = frame.get("method").and_then(Value::as_str) else {
            continue;
        };
        let id = frame.get("id").and_then(Value::as_str).map(str::to_string);
        let params = frame.get("params").cloned().unwrap_or(Value::Null);
        match method {
            "client.hello" => {
                state.ws_hellos.fetch_add(1, Ordering::SeqCst);
                let welcome =
                    json!({"hubVersion": "fake-hub", "protocolVersion": 1, "apiVersion": 1});
                match id {
                    Some(id) => {
                        let _ = ws_send(&mut socket, json!({"id": id, "result": welcome})).await;
                    }
                    None => {
                        let _ = ws_send(
                            &mut socket,
                            json!({"method": "hub.welcome", "params": welcome}),
                        )
                        .await;
                    }
                }
            }
            "client.subscribe" => {
                if params.get("scope").and_then(Value::as_str) == Some("namespace") {
                    let namespace = params
                        .get("namespace")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    state
                        .ws_scope_subscribes
                        .lock()
                        .unwrap()
                        .push(namespace.clone());
                    let ack = json!({"scope": "namespace", "namespace": namespace});
                    if let Some(id) = id {
                        let _ = ws_send(&mut socket, json!({"id": id, "result": ack})).await;
                    } else {
                        let _ = ws_send(
                            &mut socket,
                            json!({"method": "hub.subscribed", "params": ack}),
                        )
                        .await;
                    }
                    continue;
                }
                let session_id = params
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let cursor = params.get("after").cloned().unwrap_or(Value::Null);
                state
                    .ws_subscribes
                    .lock()
                    .unwrap()
                    .push((session_id.clone(), cursor.clone()));
                let _ = ws_send(
                    &mut socket,
                    json!({
                        "method": "hub.subscribed",
                        "params": {"sessionId": session_id, "cursor": cursor}
                    }),
                )
                .await;
                if let Some(id) = id {
                    let _ = ws_send(
                        &mut socket,
                        json!({"id": id, "result": {"sessionId": session_id, "cursor": cursor}}),
                    )
                    .await;
                }
                let first_scenario = state
                    .ws_scenarios_seen
                    .lock()
                    .unwrap()
                    .insert(session_id.clone());
                if session_id == "sess_snap" && first_scenario {
                    let _ = ws_send(
                        &mut socket,
                        json!({
                            "method": "hub.snapshot-required",
                            "params": {"sessionId": session_id, "reason": "cursor_out_of_range"}
                        }),
                    )
                    .await;
                } else if session_id == "sess_gap" && first_scenario {
                    // seq 1 then seq 3: the core sees a log hole (seq_gap) and resyncs.
                    let first = sample_event_value(&session_id, "evt_gap_1", 1, 1);
                    let third = sample_event_delta(&session_id, "evt_gap_3", 1, 3, 0, "x");
                    let _ = ws_send(
                        &mut socket,
                        json!({"method": "hub.event", "params": {"sessionId": session_id, "event": first}}),
                    )
                    .await;
                    let _ = ws_send(
                        &mut socket,
                        json!({"method": "hub.event", "params": {"sessionId": session_id, "event": third}}),
                    )
                    .await;
                } else if session_id != "sess_snap" && session_id != "sess_gap" {
                    let event = sample_event_value(&session_id, "evt_ws_1", 1, 1);
                    let _ = ws_send(
                        &mut socket,
                        json!({"method": "hub.event", "params": {"sessionId": session_id, "event": event}}),
                    )
                    .await;
                }
            }
            "client.ping" => {
                let _ = ws_send(&mut socket, json!({"method": "hub.pong", "params": {}})).await;
                if let Some(id) = id {
                    let _ = ws_send(&mut socket, json!({"id": id, "result": {"ok": true}})).await;
                }
            }
            "client.visibility" => {
                if let Some(visible) = params.get("visible").and_then(Value::as_bool) {
                    state.ws_visibility.lock().unwrap().push(visible);
                }
            }
            "client.unsubscribe" => {
                if let Some(id) = id {
                    let _ = ws_send(&mut socket, json!({"id": id, "result": {"ok": true}})).await;
                }
            }
            other => {
                if let Some(id) = id {
                    let _ = ws_send(
                        &mut socket,
                        json!({
                            "id": id,
                            "error": {"code": "method_not_found", "message": format!("unknown method {other}")}
                        }),
                    )
                    .await;
                }
            }
        }
    }
}

async fn spawn_fake_hub() -> (String, Arc<FakeHubState>, tokio::task::JoinHandle<()>) {
    let state = Arc::new(FakeHubState::default());
    let app = Router::new()
        .route("/health", get(health))
        .route("/api/v1/sessions", post(create_session).get(list_sessions))
        .route(
            "/api/v1/sessions/{id}",
            get(get_session).patch(patch_session),
        )
        .route("/api/v1/sessions/{id}/fork", post(fork_session))
        .route("/api/v1/sessions/{id}/rewind", post(rewind_session))
        .route("/api/v1/sessions/{id}/events", get(list_events))
        .route("/api/v1/sessions/{id}/events/stream", get(stream_events))
        .route("/api/v1/sessions/{id}/messages", get(list_messages))
        .route(
            "/api/v1/sessions/{id}/messages/search",
            get(search_session_messages),
        )
        .route("/api/v1/sessions/{id}/prompt", post(prompt))
        .route("/api/v1/sessions/{id}/cancel", post(cancel))
        .route(
            "/api/v1/sessions/{id}/permissions/{request_id}",
            post(respond_permission),
        )
        .route(
            "/api/v1/sessions/{id}/questions/{request_id}",
            post(respond_question),
        )
        .route("/api/v1/sessions/{id}/queue", get(get_queue))
        .route(
            "/api/v1/sessions/{id}/queue/{client_message_id}/cancel",
            post(cancel_queued),
        )
        .route(
            "/api/v1/sessions/{id}/queue/{client_message_id}/steer",
            post(steer_queued),
        )
        .route("/api/v1/sessions/{id}/snapshot", get(get_snapshot))
        .route("/api/v1/sessions/{id}/mode", post(set_session_mode))
        .route("/api/v1/sessions/{id}/goal", post(goal_command))
        .route("/api/v1/sessions/{id}/plan/approve", post(respond_plan))
        .route("/api/v1/search", get(search))
        .route("/api/v1/usage", get(usage_summary))
        .route("/api/v1/models", get(list_models))
        .route("/api/v1/machines", get(list_machines))
        .route("/api/v1/devices", post(register_device).get(list_devices))
        .route("/api/v1/devices/{id}", delete(delete_device))
        .route("/ws/v1/client", get(ws_handler))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake hub");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state, handle)
}

async fn wait_until<F, Fut>(label: &str, check: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let mut check = check;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if check().await {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for: {label}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// ---------------------------------------------------------------------------
// REST tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rest_client_round_trip_against_fake_hub() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base.clone(), Some("test-token".to_string()));

    // health (no auth requirement)
    let health = rest.health().await.expect("health");
    assert_eq!(health.status, "ok");
    assert_eq!(health.version, "fake-hub");
    assert_eq!(health.protocol_version, 1);
    assert_eq!(health.api_version, 1);
    assert!(health.db_ok);

    // create_session: POST /api/v1/sessions with JSON body + bearer auth
    let created = rest
        .create_session(CreateSessionRequest {
            cwd: Some("/tmp/work".to_string()),
            agent: Some("mock".to_string()),
            tag: Some("rest-test".to_string()),
            ..Default::default()
        })
        .await
        .expect("create_session");
    assert_eq!(created.session.id, "sess_new");
    assert_eq!(created.session.cwd.as_deref(), Some("/tmp/work"));
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["cwd"], "/tmp/work");
        assert_eq!(body["agent"], "mock");
        assert_eq!(body["tag"], "rest-test");
    }

    // list_sessions: namespace + limit query
    let list = rest
        .list_sessions(Some("team-a"), Some(5))
        .await
        .expect("list_sessions");
    assert_eq!(list.sessions.len(), 1);
    assert_eq!(list.sessions[0].title.as_deref(), Some("ns=team-a;limit=5"));
    assert!(list.next_cursor.is_none());
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert!(rec.uri.starts_with("/api/v1/sessions?"));
        assert!(rec.uri.contains("namespace=team-a"));
        assert!(rec.uri.contains("limit=5"));
    }

    // get_session (wrapped in {"session": ...}) + 404 error mapping
    let session: SessionDto = rest.get_session("sess_1").await.expect("get_session");
    assert_eq!(session.id, "sess_1");
    assert_eq!(session.epoch, 2);
    assert_eq!(session.last_seq, 5);
    assert_eq!(session.machine_id.as_deref(), Some("m1"));
    let err = rest.get_session("missing").await.unwrap_err();
    match err {
        ClientError::Http {
            status,
            code,
            message,
        } => {
            assert_eq!(status, 404);
            assert_eq!(code.as_deref(), Some("session_not_found"));
            assert!(message.contains("missing"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // patch_session
    let patched = rest
        .patch_session(
            "sess_1",
            PatchSessionRequest {
                title: Some("New Title".to_string()),
                title_locked: None,
                model: None,
                agent: None,
                status: None,
                epoch: None,
                metadata: None,
                metadata_patch: None,
                pinned: None,
            },
        )
        .await
        .expect("patch_session");
    assert_eq!(patched.title.as_deref(), Some("New Title"));
    {
        let rec = state.last();
        assert_eq!(rec.method, "PATCH");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1");
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["title"], "New Title");
    }

    // list_events: after=epoch:seq percent-encoded, limit
    let page = rest
        .list_events("sess_1", Some(EventCursor::new(1, 0)), Some(5))
        .await
        .expect("list_events");
    assert_eq!(page.kind, EventBatchKind::Events);
    assert_eq!(page.events.len(), 1);
    assert_eq!(page.events[0].event_id, "evt_ev_1");
    assert_eq!(page.next_cursor, Some(EventCursor::new(1, 1)));
    assert!(!page.has_more);
    {
        let rec = state.last();
        assert!(rec.uri.starts_with("/api/v1/sessions/sess_1/events?"));
        assert!(rec.uri.contains("after=1%3A0"), "uri was {}", rec.uri);
        assert!(rec.uri.contains("limit=5"));
    }

    // list_events: snapshot_required passthrough
    let page = rest
        .list_events("sess_1", Some(EventCursor::new(9, 9)), None)
        .await
        .expect("list_events snapshot_required");
    assert_eq!(page.kind, EventBatchKind::SnapshotRequired);
    assert!(page.events.is_empty());
    assert_eq!(page.reason.as_deref(), Some("epoch_changed"));

    // list_messages: envelope -> Vec<MessageJson>, limit + before query
    let messages = rest
        .list_messages("sess_1", Some(10), Some(20))
        .await
        .expect("list_messages");
    assert_eq!(messages.len(), 1);
    let msg = &messages[0];
    assert_eq!(msg.id, "msg_1");
    assert_eq!(msg.session_id, "sess_1");
    assert_eq!(msg.seq, 7);
    assert_eq!(msg.local_id.as_deref(), Some("cm_1"));
    assert_eq!(msg.role.as_deref(), Some("user"));
    assert_eq!(msg.content, json!({"type": "text", "text": "hi"}));
    assert_eq!(msg.created_at, 10);
    assert_eq!(msg.invoked_at, None);
    assert_eq!(msg.delivery_state, "delivered");
    {
        let rec = state.last();
        assert!(rec.uri.starts_with("/api/v1/sessions/sess_1/messages?"));
        assert!(rec.uri.contains("limit=10"));
        assert!(rec.uri.contains("before=20"));
    }

    // prompt: 202 -> ack, body {prompt, clientMessageId, commandId}
    let ack = rest
        .prompt("sess_1", "hello", Some("cm_x"), Some("cmd_y"), None)
        .await
        .expect("prompt");
    assert_eq!(ack.command_id, "cmd_y");
    assert_eq!(ack.state, "dispatched");
    assert_eq!(ack.client_message_id.as_deref(), Some("cm_x"));
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/prompt");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["prompt"], "hello");
        assert_eq!(body["clientMessageId"], "cm_x");
        assert_eq!(body["commandId"], "cmd_y");
    }

    // prompt: 409 runner_unavailable -> ClientError::RunnerUnavailable
    let err = rest
        .prompt("no-runner", "hello", None, None, None)
        .await
        .unwrap_err();
    assert!(err.is_runner_unavailable());
    assert!(matches!(err, ClientError::RunnerUnavailable { .. }));
    assert_eq!(err.http_status(), Some(409));
    match &err {
        ClientError::RunnerUnavailable { message } => {
            assert!(message.contains("no online runner"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // cancel
    let resp = rest
        .cancel("sess_1", Some("user_stop"))
        .await
        .expect("cancel");
    assert_eq!(resp.command_id, "cmd_cancel");
    assert_eq!(resp.state, "dispatched");
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/cancel");
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["reason"], "user_stop");
    }

    server.abort();
}

#[tokio::test]
async fn berry_client_replay_session_via_rest_applies_events_and_flags_snapshot_required() {
    let (base, _state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));
    let report = client
        .replay_session("sess_ws", None, 4)
        .await
        .expect("replay_session");
    assert_eq!(report.applied, 1);
    assert_eq!(report.pages, 1);
    assert_eq!(report.cursor, Some(EventCursor::new(1, 1)));
    assert!(report.snapshot_required.is_none());
    let view = client
        .session_view("sess_ws")
        .await
        .expect("session applied");
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].text, "hello");
    assert_eq!(view.cursor, Some(EventCursor::new(1, 1)));

    // Cursor in another epoch -> hub returns snapshot_required; client flags it.
    let report = client
        .replay_session("sess_ws", Some(EventCursor::new(9, 9)), 4)
        .await
        .expect("replay_session snapshot_required");
    assert_eq!(report.snapshot_required.as_deref(), Some("epoch_changed"));
    let view = client.session_view("sess_ws").await.unwrap();
    assert!(view.needs_resync);
    assert_eq!(view.resync_reason.as_deref(), Some("epoch_changed"));
    server.abort();
}

// ---------------------------------------------------------------------------
// WS tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn ws_client_round_trip_against_fake_hub() {
    let (base, _state, server) = spawn_fake_hub().await;
    let ws_url = format!(
        "{}/ws/v1/client?token=test-token",
        base.replacen("http://", "ws://", 1)
    );
    let mut ws = WsClient::connect(&ws_url).await.expect("ws connect");

    let hello = HubHello {
        protocol_version: 1,
        api_version: 1,
        client_kind: "client".to_string(),
        client_version: Some("0.1.0-test".to_string()),
        capabilities: None,
        token: None,
    };
    let hello_id = ws.hello(&hello).await.expect("hello");
    assert_eq!(hello_id, "c1");
    let sub_id = ws
        .subscribe("sess_ws", Some(EventCursor::new(1, 0)))
        .await
        .expect("subscribe");
    assert_eq!(sub_id, "c2");

    let mut saw_welcome = false;
    let mut saw_subscribed = false;
    let mut saw_event = false;
    for _ in 0..12 {
        if saw_welcome && saw_subscribed && saw_event {
            break;
        }
        match ws
            .next_frame(Duration::from_millis(500))
            .await
            .expect("next_frame")
        {
            Some(HubFrame::Welcome(welcome)) => {
                assert_eq!(welcome.hub_version, "fake-hub");
                assert_eq!(welcome.protocol_version, 1);
                saw_welcome = true;
            }
            Some(HubFrame::Subscribed { session_id, cursor }) => {
                assert_eq!(session_id, "sess_ws");
                // Notification carries the `after` cursor; RPC result repeats it.
                assert!(cursor.is_none() || cursor == Some(EventCursor::new(1, 0)));
                saw_subscribed = true;
            }
            Some(HubFrame::Event(notification)) => {
                assert_eq!(notification.session_id, "sess_ws");
                assert_eq!(notification.event.event_id, "evt_ws_1");
                assert_eq!(notification.event.event_type(), "message.delta");
                saw_event = true;
            }
            Some(HubFrame::Response { .. }) | Some(HubFrame::Pong) | Some(_) => {}
            None => break,
        }
    }
    assert!(saw_welcome, "missing Welcome frame");
    assert!(saw_subscribed, "missing Subscribed frame");
    assert!(saw_event, "missing Event frame");

    // ping -> Pong (after the subscribe burst)
    let ping_id = ws.ping().await.expect("ping");
    assert_eq!(ping_id, "c3");
    let mut saw_pong = false;
    for _ in 0..10 {
        if saw_pong {
            break;
        }
        match ws
            .next_frame(Duration::from_millis(500))
            .await
            .expect("next_frame")
        {
            Some(HubFrame::Pong) => saw_pong = true,
            Some(HubFrame::Response { id, result }) => {
                assert_eq!(id, "c3");
                assert_eq!(result, json!({"ok": true}));
            }
            Some(_) => {}
            None => break,
        }
    }
    assert!(saw_pong, "missing Pong frame");

    let unsub_id = ws.unsubscribe("sess_ws").await.expect("unsubscribe");
    assert_eq!(unsub_id, "c4");

    // Unknown method -> Error frame (method_not_found) when a response is expected.
    let _ = ws
        .send_request("client.unknown", json!({}))
        .await
        .expect("unknown request");
    let mut saw_error = false;
    for _ in 0..10 {
        if saw_error {
            break;
        }
        match ws
            .next_frame(Duration::from_millis(500))
            .await
            .expect("next_frame")
        {
            Some(HubFrame::Error(err)) => {
                if err.code == "method_not_found" {
                    saw_error = true;
                }
            }
            Some(_) => {}
            None => break,
        }
    }
    assert!(saw_error, "missing Error(method_not_found) frame");

    ws.close().await.expect("close");
    server.abort();
}

#[tokio::test]
async fn berry_client_connect_ws_applies_events_and_snapshot_required() {
    let (base, _state, server) = spawn_fake_hub().await;
    let ws_url = format!("{}/ws/v1/client", base.replacen("http://", "ws://", 1));
    let config = BerryClientConfig::new(base, ws_url, Some("test-token".to_string()))
        .with_client_version("0.1.0-test");
    let client = BerryClient::new(config);

    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });

    client.connect_ws().await.expect("connect_ws");

    // open_session -> client.subscribe -> fake hub replays hub.event.
    let sub_id = client
        .open_session("sess_ws", None)
        .await
        .expect("open_session");
    assert!(sub_id.starts_with('c'), "request id was {sub_id}");

    wait_until("sess_ws event applied", || async {
        client
            .session_view("sess_ws")
            .await
            .map(|view| !view.streams.is_empty())
            .unwrap_or(false)
    })
    .await;

    let view = client.session_view("sess_ws").await.expect("view");
    assert_eq!(view.epoch, 1);
    assert_eq!(view.cursor, Some(EventCursor::new(1, 1)));
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].stream_id, "s1");
    assert_eq!(view.streams[0].text, "hello");

    // hub.snapshot-required for a subscribed session: the core flags
    // `needs_resync`, fetches the snapshot itself and re-subscribes from the
    // snapshot's cursor. (The fake hub sends the notice once per session.)
    client
        .open_session("sess_snap", None)
        .await
        .expect("open_session snap");
    wait_until("sess_snap auto resynced", || async {
        let view = client.session_view("sess_snap").await;
        let resubscribed = _state.subscribes().last().is_some_and(|(sid, after)| {
            sid == "sess_snap" && after == &json!({"epoch": 2, "seq": 3})
        });
        view.map(|view| {
            !view.needs_resync && view.cursor == Some(EventCursor::new(2, 3)) && resubscribed
        })
        .unwrap_or(false)
    })
    .await;
    {
        let snap_view = client.session_view("sess_snap").await.unwrap();
        assert!(!snap_view.needs_resync);
        assert_eq!(snap_view.cursor, Some(EventCursor::new(2, 3)));
        let snapshot_fetches: Vec<RecordedRequest> = _state
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|rec| rec.method == "GET" && rec.uri.contains("/snapshot"))
            .cloned()
            .collect();
        assert!(
            snapshot_fetches
                .iter()
                .any(|rec| rec.uri.contains("/api/v1/sessions/sess_snap/snapshot")),
            "auto resync fetched the snapshot: {snapshot_fetches:?}"
        );
        let subscribes = _state.subscribes();
        let (resub_sid, resub_after) = subscribes.last().unwrap();
        assert_eq!(resub_sid, "sess_snap");
        assert_eq!(resub_after, &json!({"epoch": 2, "seq": 3}));
    }

    // Connection state reflects the hub.welcome handshake.
    let snapshot = client.snapshot().await;
    assert_eq!(snapshot.connection.status, ConnectionStatus::Connected);
    assert_eq!(snapshot.connection.hub_version.as_deref(), Some("fake-hub"));
    assert_eq!(snapshot.connection.protocol_version, Some(1));
    assert_eq!(snapshot.connection.api_version, Some(1));

    // Notifications recorded: HubFrame + Connected; a live hub.event arrives
    // as `Event` with its changes (not as a separate StateChanges), while
    // snapshot/auto-resync paths still report StateChanges.
    {
        let got = seen.lock().unwrap();
        assert!(got.iter().any(|n| matches!(
            n,
            ClientNotification::Connected { hub_version, protocol_version: 1, .. }
                if hub_version == "fake-hub"
        )));
        assert!(
            got.iter()
                .any(|n| matches!(n, ClientNotification::HubFrame { .. }))
        );
        assert!(got.iter().any(|n| matches!(
            n,
            ClientNotification::Event { session_id, changes, .. }
                if session_id == "sess_ws"
                    && changes.iter().any(|c| matches!(c, StateChange::StreamDelta { .. }))
        )));
        assert!(!got.iter().any(|n| matches!(
            n,
            ClientNotification::StateChanges { changes }
                if changes.iter().any(|c| matches!(
                    c,
                    StateChange::StreamDelta { session_id, .. } if session_id == "sess_ws"
                ))
        )));
        assert!(got.iter().any(|n| matches!(
            n,
            ClientNotification::StateChanges { changes }
                if changes.iter().any(|c| matches!(
                    c,
                    StateChange::NeedsResync { reason, session_id }
                        if session_id == "sess_snap" && reason == "cursor_out_of_range"
                ))
        )));
    }

    // ws_ping works while connected.
    let ping_id = client.ws_ping().await.expect("ws_ping");
    assert!(ping_id.starts_with('c'));

    // disconnect -> status cleared, subsequent WS commands fail NotConnected.
    client.disconnect_ws().await;
    assert_eq!(
        client.state().await.connection.status,
        ConnectionStatus::Disconnected
    );
    assert!(matches!(
        client.ws_ping().await.unwrap_err(),
        ClientError::NotConnected
    ));

    server.abort();
}

// ---------------------------------------------------------------------------
// Web-parity features: auto resync, scope + visibility, filtered list, prompt
// ---------------------------------------------------------------------------

#[tokio::test]
async fn berry_client_ws_log_gap_auto_resyncs_and_reports_the_gap() {
    let (base, state, server) = spawn_fake_hub().await;
    let ws_url = format!("{}/ws/v1/client", base.replacen("http://", "ws://", 1));
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        ws_url,
        Some("test-token".to_string()),
    ));
    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });
    client.connect_ws().await.expect("connect_ws");
    client
        .open_session("sess_gap", None)
        .await
        .expect("open_session sess_gap");
    wait_until("sess_gap resynced after seq gap", || async {
        let resubscribed = state.subscribes().last().is_some_and(|(sid, after)| {
            sid == "sess_gap" && after == &json!({"epoch": 2, "seq": 3})
        });
        client
            .session_view("sess_gap")
            .await
            .map(|view| {
                !view.needs_resync && view.cursor == Some(EventCursor::new(2, 3)) && resubscribed
            })
            .unwrap_or(false)
    })
    .await;
    {
        let subscribes = state.subscribes();
        let (sid, after) = subscribes.last().unwrap();
        assert_eq!(sid, "sess_gap");
        assert_eq!(after, &json!({"epoch": 2, "seq": 3}));
    }
    {
        let got = seen.lock().unwrap();
        assert!(got.iter().any(|n| matches!(
            n,
            ClientNotification::Event { session_id, changes, .. }
                if session_id == "sess_gap"
                    && changes.iter().any(|c| matches!(
                        c,
                        StateChange::NeedsResync { reason, .. }
                            if reason.starts_with("seq_gap")
                    ))
        )));
        // The stream-desync style reasons never trigger a resync on their own;
        // this one is a real log hole, so the snapshot was fetched.
        let snapshot_fetches: Vec<RecordedRequest> = state
            .requests
            .lock()
            .unwrap()
            .iter()
            .filter(|rec| rec.method == "GET" && rec.uri.contains("/snapshot"))
            .cloned()
            .collect();
        assert!(
            snapshot_fetches
                .iter()
                .any(|rec| rec.uri.contains("/api/v1/sessions/sess_gap/snapshot"))
        );
    }
    client.disconnect_ws().await;
    server.abort();
}

#[tokio::test]
async fn berry_client_scope_subscription_and_visibility_replay_after_reconnect() {
    let (base, state, server) = spawn_fake_hub().await;
    let ws_url = format!("{}/ws/v1/client", base.replacen("http://", "ws://", 1));
    let config = BerryClientConfig::new(base, ws_url, Some("test-token".to_string()))
        .with_reconnect_base_delay_ms(10);
    let client = BerryClient::new(config);
    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });
    client
        .connect_ws_with_reconnect()
        .await
        .expect("connect_ws_with_reconnect");
    client
        .subscribe_namespace(Some("team"))
        .await
        .expect("subscribe_namespace");
    client.set_visibility(false).await.expect("set_visibility");

    wait_until("scope ack + visibility recorded", || async {
        state.ws_scope_subscribes.lock().unwrap().len() == 1
            && state.ws_visibility.lock().unwrap().len() == 1
    })
    .await;
    assert_eq!(
        state.ws_scope_subscribes.lock().unwrap().as_slice(),
        &[Some("team".to_string())]
    );
    assert_eq!(state.ws_visibility.lock().unwrap().as_slice(), &[false]);
    wait_until("ScopeSubscribed notification", || async {
        seen.lock().unwrap().iter().any(|n| matches!(
            n,
            ClientNotification::ScopeSubscribed { namespace } if namespace.as_deref() == Some("team")
        ))
    })
    .await;

    // Reconnect: both connection-scoped notifications are re-sent.
    state.drop_open_ws();
    wait_until("scope + visibility replayed after reconnect", || async {
        state.ws_connections.load(Ordering::SeqCst) >= 2
            && state.ws_scope_subscribes.lock().unwrap().len() >= 2
            && state.ws_visibility.lock().unwrap().len() >= 2
    })
    .await;
    assert_eq!(
        state.ws_scope_subscribes.lock().unwrap().as_slice(),
        &[Some("team".to_string()), Some("team".to_string())]
    );
    assert_eq!(
        state.ws_visibility.lock().unwrap().as_slice(),
        &[false, false]
    );

    client.unsubscribe_namespace().await.expect("unsubscribe");
    client.disconnect_ws().await;
    server.abort();
}

#[tokio::test]
async fn berry_client_list_sessions_filtered_query_etag_and_304() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));
    let page: SessionListPage = client
        .list_sessions_filtered(SessionListQuery {
            namespace: Some("team".to_string()),
            limit: Some(5),
            archived: Some("exclude".to_string()),
            pinned: Some("true".to_string()),
            if_none_match: None,
        })
        .await
        .expect("list_sessions_filtered");
    assert!(!page.not_modified);
    assert_eq!(page.etag.as_deref(), Some("\"sessions-v1\""));
    let data = page.data.expect("data");
    assert_eq!(
        data.sessions[0].title.as_deref(),
        Some("ns=team;limit=5;archived=exclude;pinned=true")
    );
    let uri = state.last().uri;
    assert!(uri.contains("limit=5"), "{uri}");
    assert!(uri.contains("namespace=team"), "{uri}");
    assert!(uri.contains("archived=exclude"), "{uri}");
    assert!(uri.contains("pinned=true"), "{uri}");

    let page = client
        .list_sessions_filtered(SessionListQuery {
            if_none_match: page.etag.clone(),
            ..SessionListQuery::default()
        })
        .await
        .expect("conditional list");
    assert!(page.not_modified);
    assert_eq!(page.etag.as_deref(), Some("\"sessions-v1\""));
    assert!(page.data.is_none());
    server.abort();
}

#[tokio::test]
async fn berry_client_send_prompt_with_command_id_and_attachments() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));
    let ack = client
        .send_prompt_with(
            "sess_1",
            "look at this",
            Some("cm_attach"),
            Some("cmd_attach"),
            Some(vec![AttachmentRef {
                file_id: "file_1".to_string(),
                filename: Some("a.txt".to_string()),
                mime: Some("text/plain".to_string()),
                size: Some(3),
                download_token: None,
            }]),
        )
        .await
        .expect("send_prompt_with");
    assert_eq!(ack.client_message_id.as_deref(), Some("cm_attach"));
    let rec = state.last();
    assert_eq!(rec.method, "POST");
    assert_eq!(rec.uri, "/api/v1/sessions/sess_1/prompt");
    let body: Value = serde_json::from_str(&rec.body).unwrap();
    assert_eq!(body["prompt"], "look at this");
    assert_eq!(body["clientMessageId"], "cm_attach");
    assert_eq!(body["commandId"], "cmd_attach");
    assert_eq!(body["attachments"][0]["fileId"], "file_1");
    assert_eq!(body["attachments"][0]["filename"], "a.txt");
    assert_eq!(body["attachments"][0]["size"], 3);
    server.abort();
}

// ---------------------------------------------------------------------------
// Permission response tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rest_client_respond_permission_round_trip_and_error_mapping() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base.clone(), Some("test-token".to_string()));

    // Full body: optionId + payload + commandId (camelCase), path + auth.
    let resp = rest
        .respond_permission(
            "sess_1",
            "perm-42",
            Some("allow_once"),
            Some(json!({"note": "ok"})),
            Some("cmd_perm"),
        )
        .await
        .expect("respond_permission");
    assert_eq!(resp.command_id, "cmd_perm");
    assert_eq!(resp.state, "dispatched");
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/permissions/perm-42");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["commandId"], "cmd_perm");
        assert_eq!(body["optionId"], "allow_once");
        assert_eq!(body["payload"], json!({"note": "ok"}));
    }

    // Optional fields omitted; requestId is percent-encoded as one path segment.
    let resp = rest
        .respond_permission("sess_1", "perm/with space", None, None, None)
        .await
        .expect("respond_permission minimal");
    assert_eq!(resp.command_id, "cmd_perm_generated");
    {
        let rec = state.last();
        assert_eq!(
            rec.uri,
            "/api/v1/sessions/sess_1/permissions/perm%2Fwith%20space"
        );
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body, json!({}), "all optional fields omitted");
    }

    // 409 runner_unavailable -> RunnerUnavailable.
    let err = rest
        .respond_permission("no-runner", "perm-1", Some("allow_once"), None, None)
        .await
        .unwrap_err();
    assert!(matches!(err, ClientError::RunnerUnavailable { .. }));
    assert_eq!(err.http_status(), Some(409));

    // 404 session_not_found -> Http.
    let err = rest
        .respond_permission("missing", "perm-1", None, None, None)
        .await
        .unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 404);
            assert_eq!(code.as_deref(), Some("session_not_found"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // BerryClient wrapper forwards to the same endpoint.
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));
    let resp = client
        .respond_permission(
            "sess_1",
            "perm-99",
            Some("allow_always"),
            None,
            Some("cmd_x"),
        )
        .await
        .expect("client respond_permission");
    assert_eq!(resp.command_id, "cmd_x");
    assert_eq!(resp.state, "dispatched");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_1/permissions/perm-99"
    );

    server.abort();
}

// ---------------------------------------------------------------------------
// SSE client tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn sse_client_streams_events_and_snapshot_required_against_fake_hub() {
    let (base, state, server) = spawn_fake_hub().await;

    // Replay + live events: two berry-event frames, then EOF.
    let mut stream = SseClient::connect(
        &base,
        Some("test-token"),
        "sess_sse",
        Some(EventCursor::new(1, 0)),
    )
    .await
    .expect("sse connect");
    assert_eq!(stream.session_id(), "sess_sse");
    match stream.next_frame().await.expect("first frame") {
        SseFrame::Event(event) => {
            assert_eq!(event.event_id, "evt_sse_1");
            assert_eq!(event.seq, Some(1));
        }
        other => panic!("unexpected first frame: {other:?}"),
    }
    match stream.next_frame().await.expect("second frame") {
        SseFrame::Event(event) => {
            assert_eq!(event.event_id, "evt_sse_2");
            assert_eq!(event.seq, Some(2));
        }
        other => panic!("unexpected second frame: {other:?}"),
    }
    assert!(stream.next_frame().await.is_none(), "SSE stream ended");
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert!(
            rec.uri
                .starts_with("/api/v1/sessions/sess_sse/events/stream"),
            "uri was {}",
            rec.uri
        );
        assert!(rec.uri.contains("after=1%3A0"), "uri was {}", rec.uri);
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        assert_eq!(rec.last_event_id.as_deref(), Some("1:0"));
    }

    // snapshot-required frame.
    let mut snap = SseClient::connect(&base, Some("test-token"), "sess_sse_snap", None)
        .await
        .expect("sse connect snap");
    match snap.next_frame().await.expect("snapshot frame") {
        SseFrame::SnapshotRequired { session_id, reason } => {
            assert_eq!(session_id, "sess_sse_snap");
            assert_eq!(reason, "cursor_out_of_range");
        }
        other => panic!("unexpected frame: {other:?}"),
    }
    assert!(snap.next_frame().await.is_none());
    {
        let rec = state.last();
        assert!(!rec.uri.contains("after="), "no cursor sent: {}", rec.uri);
        assert_eq!(rec.last_event_id, None);
    }

    // Non-2xx maps like REST errors (404 session_not_found).
    let err = SseClient::connect(&base, Some("test-token"), "missing", None)
        .await
        .err()
        .expect("connect must fail for missing session");
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 404);
            assert_eq!(code.as_deref(), Some("session_not_found"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    server.abort();
}

#[tokio::test]
async fn berry_client_connect_sse_applies_events_and_snapshot_required() {
    let (base, _state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    client
        .connect_sse("sess_sse", Some(EventCursor::new(1, 0)))
        .await
        .expect("connect_sse");
    wait_until("sse events applied", || async {
        client
            .session_view("sess_sse")
            .await
            .map(|view| view.cursor == Some(EventCursor::new(1, 2)))
            .unwrap_or(false)
    })
    .await;
    let view = client.session_view("sess_sse").await.unwrap();
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].text, "hello world");
    assert!(!view.needs_resync);

    client
        .connect_sse("sess_sse_snap", None)
        .await
        .expect("connect_sse snap");
    wait_until("sse snapshot required applied", || async {
        client
            .session_view("sess_sse_snap")
            .await
            .map(|view| view.needs_resync)
            .unwrap_or(false)
    })
    .await;
    let snap_view = client.session_view("sess_sse_snap").await.unwrap();
    assert_eq!(
        snap_view.resync_reason.as_deref(),
        Some("cursor_out_of_range")
    );

    client.disconnect_sse("sess_sse").await;
    client.disconnect_sse("sess_sse_snap").await;
    server.abort();
}

// ---------------------------------------------------------------------------
// WS reconnect tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn berry_client_reconnects_and_resubscribes_with_local_cursor() {
    let (base, state, server) = spawn_fake_hub().await;
    let ws_url = format!("{}/ws/v1/client", base.replacen("http://", "ws://", 1));
    let config = BerryClientConfig::new(base, ws_url, Some("test-token".to_string()))
        .with_client_version("0.1.0-test")
        .with_reconnect_base_delay_ms(10);
    let client = BerryClient::new(config);

    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });

    client
        .connect_ws_with_reconnect()
        .await
        .expect("connect_ws_with_reconnect");
    client
        .open_session("sess_ws", None)
        .await
        .expect("open_session");

    wait_until("first ws event applied", || async {
        client
            .session_view("sess_ws")
            .await
            .map(|view| view.cursor == Some(EventCursor::new(1, 1)))
            .unwrap_or(false)
    })
    .await;

    assert_eq!(state.ws_connections.load(Ordering::SeqCst), 1);
    assert_eq!(state.subscribes().len(), 1);
    assert!(
        state.subscribes()[0].1.is_null(),
        "first subscribe had no after cursor"
    );
    assert_eq!(state.ws_hellos.load(Ordering::SeqCst), 1);

    // Drop the server-side socket: the supervisor should reconnect, re-send
    // hello, and re-subscribe using the local cursor (1,1).
    state.drop_open_ws();
    wait_until("reconnected and resubscribed", || async {
        state.ws_connections.load(Ordering::SeqCst) >= 2
            && state.ws_hellos.load(Ordering::SeqCst) >= 2
            && state.subscribes().len() >= 2
    })
    .await;

    let subscribes = state.subscribes();
    let (session_id, after) = &subscribes[1];
    assert_eq!(session_id, "sess_ws");
    assert_eq!(after, &json!({"epoch": 1, "seq": 1}));
    assert_eq!(state.ws_hellos.load(Ordering::SeqCst), 2);

    // Notifications: Disconnected for the outage, then Connected on the new
    // welcome; connection state is back to Connected with the hub version.
    wait_until("connected notification after reconnect", || async {
        let (connected, disconnected) = {
            let got = seen.lock().unwrap();
            let connected = got
                .iter()
                .filter(|n| matches!(n, ClientNotification::Connected { .. }))
                .count();
            let disconnected = got
                .iter()
                .filter(|n| matches!(n, ClientNotification::Disconnected { .. }))
                .count();
            (connected, disconnected)
        };
        connected >= 2
            && disconnected >= 1
            && client.snapshot().await.connection.status == ConnectionStatus::Connected
    })
    .await;
    {
        let got = seen.lock().unwrap();
        let kinds: Vec<&str> = got
            .iter()
            .map(|n| match n {
                ClientNotification::Disconnected { .. } => "disconnected",
                ClientNotification::Connected { .. } => "connected",
                _ => "other",
            })
            .collect();
        assert!(kinds.contains(&"disconnected"), "kinds: {kinds:?}");
        assert!(
            kinds.iter().filter(|k| **k == "connected").count() >= 2,
            "expected initial + reconnect Connected, kinds: {kinds:?}"
        );
    }
    let snapshot = client.snapshot().await;
    assert_eq!(snapshot.connection.status, ConnectionStatus::Connected);
    assert_eq!(snapshot.connection.reconnect_attempt, 0);

    // disconnect_ws stops reconnecting for good.
    client.disconnect_ws().await;
    assert_eq!(
        client.state().await.connection.status,
        ConnectionStatus::Disconnected
    );
    let connections_after_disconnect = state.ws_connections.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        state.ws_connections.load(Ordering::SeqCst),
        connections_after_disconnect,
        "no reconnect after explicit disconnect_ws"
    );

    // shutdown() is idempotent here and tears down SSE tasks as well.
    client.shutdown().await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    assert_eq!(
        state.ws_connections.load(Ordering::SeqCst),
        connections_after_disconnect
    );

    server.abort();
}

// ---------------------------------------------------------------------------
// Outbox tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn berry_client_outbox_retries_failed_prompt_idempotently() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    state.fail_prompts("sess_flaky", 1);
    let err = client
        .send_prompt("sess_flaky", "retry me", Some("cm_fixed"))
        .await
        .unwrap_err();
    assert!(err.is_runner_unavailable());

    let outbox = client.outbox();
    assert_eq!(outbox.len(), 1);
    assert_eq!(outbox[0].session_id, "sess_flaky");
    assert_eq!(outbox[0].client_message_id, "cm_fixed");
    assert_eq!(outbox[0].prompt, "retry me");
    assert_eq!(outbox[0].attempts, 1);
    assert!(
        outbox[0]
            .last_error
            .as_deref()
            .unwrap()
            .contains("runner unavailable")
    );
    // Failed prompt did not append a local message.
    assert!(client.session_view("sess_flaky").await.is_none());

    let ack = client.retry_prompt("cm_fixed").await.expect("retry_prompt");
    assert_eq!(ack.state, "dispatched");
    assert!(client.outbox().is_empty(), "delivered entry removed");
    let reqs = state.requests_matching("POST", "/prompt");
    assert_eq!(reqs.len(), 2);
    for rec in &reqs {
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["prompt"], "retry me");
        assert_eq!(body["clientMessageId"], "cm_fixed", "same id on retry");
    }
    // Local optimistic user message recorded after delivery.
    let view = client.session_view("sess_flaky").await.expect("view");
    assert!(view.messages.iter().any(|m| m.text == "retry me"));

    // Unknown id -> Protocol error.
    assert!(matches!(
        client.retry_prompt("cm_fixed").await.unwrap_err(),
        ClientError::Protocol(_)
    ));

    // retry_outbox retries every pending entry.
    state.fail_prompts("sess_a", 1);
    state.fail_prompts("sess_b", 1);
    assert!(client.send_prompt("sess_a", "pa", None).await.is_err());
    assert!(client.send_prompt("sess_b", "pb", None).await.is_err());
    assert_eq!(client.outbox().len(), 2);
    let report = client.retry_outbox().await;
    assert_eq!(report.attempted, 2);
    assert_eq!(report.delivered.len(), 2);
    assert!(report.failed.is_empty());
    assert!(client.outbox().is_empty());

    server.abort();
}

// ---------------------------------------------------------------------------
// M3 B9b: search / models / devices / queue / snapshot tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rest_client_search_and_session_search_round_trip() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    let res = rest
        .search("hello world & more", Some(5), None)
        .await
        .expect("search");
    assert_eq!(res.sessions.len(), 1);
    assert_eq!(res.sessions[0].id, "sess_hit");
    assert_eq!(
        res.sessions[0].title.as_deref(),
        Some("q=hello world & more;limit=5")
    );
    assert_eq!(res.messages.len(), 1);
    let hit = &res.messages[0];
    assert_eq!(hit.session_id, "sess_hit");
    assert_eq!(hit.message_id, "msg_hit");
    assert_eq!(hit.seq, 7);
    assert_eq!(hit.role.as_deref(), Some("user"));
    assert_eq!(hit.snippet, "...hello world & more...");
    assert_eq!(hit.created_at, 123);
    assert_eq!(hit.session_tag.as_deref(), Some("tag-a"));
    assert_eq!(hit.session_title.as_deref(), Some("Hit title"));
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(
            rec.uri,
            "/api/v1/search?q=hello%20world%20%26%20more&limit=5"
        );
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }

    // sessionId scoped: sessions empty, query percent-encoded, no limit.
    let res = rest
        .search("keyword", None, Some("sess/1"))
        .await
        .expect("search scoped");
    assert!(res.sessions.is_empty());
    assert_eq!(res.messages[0].session_id, "sess/1");
    assert_eq!(
        state.last().uri,
        "/api/v1/search?q=keyword&sessionId=sess%2F1"
    );

    // Empty sessionId is treated as absent.
    let res = rest
        .search("keyword", None, Some(""))
        .await
        .expect("search empty sessionId");
    assert_eq!(res.sessions.len(), 1);
    assert_eq!(state.last().uri, "/api/v1/search?q=keyword");

    // 400 invalid_query.
    let err = rest.search("", None, None).await.unwrap_err();
    match err {
        ClientError::Http {
            status,
            code,
            message,
        } => {
            assert_eq!(status, 400);
            assert_eq!(code.as_deref(), Some("invalid_query"));
            assert!(message.contains("q"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // 404 session_not_found for an unknown sessionId.
    let err = rest.search("x", None, Some("missing")).await.unwrap_err();
    assert_eq!(err.http_status(), Some(404));
    assert_eq!(err.code(), Some("session_not_found"));

    // Session-scoped message search.
    let res = rest
        .search_session_messages("sess_1", "find me", Some(3))
        .await
        .expect("session search");
    assert!(res.sessions.is_empty());
    assert_eq!(res.messages.len(), 1);
    assert_eq!(res.messages[0].session_id, "sess_1");
    assert_eq!(res.messages[0].message_id, "msg_s_hit");
    assert_eq!(res.messages[0].seq, 3);
    assert_eq!(res.messages[0].role.as_deref(), Some("assistant"));
    assert_eq!(res.messages[0].snippet, "limit=3:find me");
    assert_eq!(res.messages[0].created_at, 456);
    assert!(res.messages[0].session_tag.is_none());
    assert!(res.messages[0].session_title.is_none());
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(
            rec.uri,
            "/api/v1/sessions/sess_1/messages/search?q=find%20me&limit=3"
        );
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }
    // No limit -> hub default.
    let res = rest
        .search_session_messages("sess_1", "find", None)
        .await
        .expect("session search default limit");
    assert_eq!(res.messages[0].snippet, "limit=20:find");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_1/messages/search?q=find"
    );
    // Session id in the path is percent-encoded as one segment.
    let _ = rest
        .search_session_messages("sess/1", "q", None)
        .await
        .expect("encoded session id");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess%2F1/messages/search?q=q"
    );
    // 404 session_not_found.
    let err = rest
        .search_session_messages("missing", "q", None)
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), Some(404));
    assert_eq!(err.code(), Some("session_not_found"));
    // 400 invalid_query.
    let err = rest
        .search_session_messages("sess_1", "   ", None)
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), Some(400));
    assert_eq!(err.code(), Some("invalid_query"));

    server.abort();
}

#[tokio::test]
async fn rest_client_models_catalog_round_trip() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    let catalog = rest.list_models(None).await.expect("list_models");
    assert_eq!(catalog.source, "builtin");
    assert_eq!(catalog.updated_at, Some(1_710_000_000_000));
    assert_eq!(catalog.models.len(), 2);
    let opus = &catalog.models[0];
    assert_eq!(opus.id, "opus");
    assert_eq!(opus.name.as_deref(), Some("Opus"));
    assert_eq!(opus.provider.as_deref(), Some("anthropic"));
    assert_eq!(opus.group.as_deref(), Some("claude"));
    assert_eq!(opus.description.as_deref(), Some("Claude Opus alias"));
    assert_eq!(opus.context_window, Some(1_000_000));
    assert_eq!(opus.max_output_tokens, Some(64_000));
    assert_eq!(opus.reasoning_effort_options, vec!["low", "medium"]);
    assert_eq!(opus.default_reasoning_effort.as_deref(), Some("max"));
    assert_eq!(opus.supports_vision, Some(true));
    assert_eq!(opus.agents, Some(vec!["claude".to_string()]));
    assert_eq!(opus.tags, vec!["builtin"]);
    assert_eq!(opus.deprecated, Some(false));
    let generic = &catalog.models[1];
    assert_eq!(generic.id, "generic");
    assert_eq!(generic.name.as_deref(), Some("Generic"));
    assert!(generic.provider.is_none());
    assert!(generic.agents.is_none());
    assert!(generic.reasoning_effort_options.is_empty());
    assert!(generic.tags.is_empty());
    assert!(generic.context_window.is_none());
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/models");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }

    // agent filter.
    let filtered = rest
        .list_models(Some("claude"))
        .await
        .expect("models claude");
    assert_eq!(filtered.models.len(), 2);
    assert_eq!(state.last().uri, "/api/v1/models?agent=claude");

    // Unknown agent -> 200 with an empty catalog.
    let empty = rest
        .list_models(Some("unknown"))
        .await
        .expect("models unknown");
    assert!(empty.models.is_empty());
    assert_eq!(empty.source, "builtin");

    // agent percent-encoded in the query.
    let _ = rest
        .list_models(Some("claude code/x"))
        .await
        .expect("models encoded");
    assert_eq!(state.last().uri, "/api/v1/models?agent=claude%20code%2Fx");

    // Empty agent is treated as absent.
    let all = rest
        .list_models(Some(""))
        .await
        .expect("models empty agent");
    assert_eq!(all.models.len(), 2);
    assert_eq!(state.last().uri, "/api/v1/models");

    server.abort();
}

#[tokio::test]
async fn rest_client_machines_and_create_session_round_trip() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    // list_machines: GET /api/v1/machines with bearer auth, full MachineDto parse.
    let machines = rest.list_machines(None).await.expect("list_machines");
    assert_eq!(machines.machines.len(), 2);
    let online = &machines.machines[0];
    assert_eq!(online.id, "m_online");
    assert_eq!(online.namespace, "default");
    assert_eq!(online.name.as_deref(), Some("mac-mini"));
    assert_eq!(online.runner_version.as_deref(), Some("29.282-stack"));
    assert_eq!(online.online_state, "online");
    assert!(online.is_online());
    assert_eq!(online.last_seen_at, Some(1_710_000_000_000));
    assert_eq!(online.created_at, 1_700_000_000_000);
    assert_eq!(online.updated_at, 1_710_000_000_000);
    let caps = online.capabilities.as_ref().expect("capabilities");
    assert_eq!(caps["terminal"], true);
    assert_eq!(caps["agents"][0], "claude");
    let health = online.health.as_ref().expect("health");
    assert_eq!(health.collected_at, Some(1_710_000_000_000));
    assert_eq!(health.cpu_count, Some(8));
    assert_eq!(health.load1m, Some(2.4));
    assert_eq!(health.memory_percent, Some(64.0));
    assert_eq!(health.disk_used_bytes, Some(150_000_000_000));
    assert_eq!(online.runner_build.as_ref().unwrap().sha256, "abc123");
    assert_eq!(online.metadata.as_ref().unwrap()["platform"], "darwin");
    assert!(online.draining);
    assert_eq!(online.draining_until, Some(1_710_000_030_000));
    assert_eq!(online.slot.as_deref(), Some("b"));
    assert_eq!(online.generation, Some(2));
    assert_eq!(online.role.as_deref(), Some("active"));
    let offline = &machines.machines[1];
    assert_eq!(offline.id, "m_offline");
    assert!(!offline.is_online());
    assert!(offline.name.is_none());
    assert!(offline.runner_version.is_none());
    assert!(offline.last_seen_at.is_none());
    assert!(offline.health.is_none());
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/machines");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }

    // namespace filter is percent-encoded; empty namespace is treated as absent.
    let _ = rest
        .list_machines(Some("team a/x"))
        .await
        .expect("machines namespace");
    assert_eq!(state.last().uri, "/api/v1/machines?namespace=team%20a%2Fx");
    let _ = rest
        .list_machines(Some("  "))
        .await
        .expect("machines blank namespace");
    assert_eq!(state.last().uri, "/api/v1/machines");

    // Hub error pass-through: 403 namespace_forbidden keeps status + code.
    let err = rest.list_machines(Some("forbidden")).await.unwrap_err();
    assert_eq!(err.http_status(), Some(403));
    assert_eq!(err.code(), Some("namespace_forbidden"));

    // create_session_for_machine: POST /api/v1/sessions body
    // {machineId, agent, model?, cwd?, tag?}; returns the unwrapped SessionDto.
    let session = rest
        .create_session_for_machine(
            "m_online",
            "claude",
            Some("glm-5.4"),
            Some("/tmp/work"),
            Some("b10c"),
        )
        .await
        .expect("create_session_for_machine");
    assert_eq!(session.id, "sess_new");
    assert_eq!(session.machine_id.as_deref(), Some("m_online"));
    assert_eq!(session.agent.as_deref(), Some("claude"));
    assert_eq!(session.model.as_deref(), Some("glm-5.4"));
    assert_eq!(session.cwd.as_deref(), Some("/tmp/work"));
    assert_eq!(session.tag.as_deref(), Some("b10c"));
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["machineId"], "m_online");
        assert_eq!(body["agent"], "claude");
        assert_eq!(body["model"], "glm-5.4");
        assert_eq!(body["cwd"], "/tmp/work");
        assert_eq!(body["tag"], "b10c");
        // Unset protocol fields serialize as `null` (Option fields have no
        // skip_serializing_if); the hub treats null as absent.
        assert!(body["namespace"].is_null());
        assert!(body["sessionId"].is_null());
        assert!(body["metadata"].is_null());
    }

    // Blank optional strings are omitted from the body (null, not "").
    let minimal = rest
        .create_session_for_machine("m_online", "codex", Some("  "), None, Some(""))
        .await
        .expect("minimal create_session");
    assert_eq!(minimal.id, "sess_new");
    {
        let body: Value = serde_json::from_str(&state.last().body).unwrap();
        assert_eq!(body["machineId"], "m_online");
        assert_eq!(body["agent"], "codex");
        assert!(body["model"].is_null());
        assert!(body["cwd"].is_null());
        assert!(body["tag"].is_null());
    }

    // Hub error pass-through: 409 runner_unavailable → RunnerUnavailable;
    // 400 invalid_request keeps status + code.
    let err = rest
        .create_session_for_machine("m_offline", "unavailable", None, None, None)
        .await
        .unwrap_err();
    assert!(err.is_runner_unavailable());
    assert_eq!(err.code(), Some("runner_unavailable"));
    assert_eq!(err.http_status(), Some(409));
    let err = rest
        .create_session_for_machine("m_online", "bad-request", None, None, None)
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), Some(400));
    assert_eq!(err.code(), Some("invalid_request"));

    server.abort();
}

#[tokio::test]
async fn rest_client_usage_summary_round_trip() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    let summary = rest
        .usage_summary(None, None, None, None)
        .await
        .expect("usage summary");
    assert_eq!(summary.input_tokens, 130);
    assert_eq!(summary.output_tokens, 85);
    assert_eq!(summary.cache_read_tokens, 5);
    assert_eq!(summary.cache_creation_tokens, 3);
    assert_eq!(summary.thought_tokens, 10);
    assert_eq!(summary.total_tokens, 225);
    assert_eq!(summary.events, 3);
    assert_eq!(summary.first_timestamp, Some(1000));
    assert_eq!(summary.last_timestamp, Some(2000));
    assert_eq!(summary.by_model.len(), 2);
    assert_eq!(summary.by_model[0].model, "glm-5.3-flash");
    assert_eq!(summary.by_model[0].total_tokens, 15);
    assert_eq!(summary.by_model[0].events, 1);
    assert_eq!(summary.by_model[1].model, "glm-5.4");
    assert_eq!(summary.by_model[1].input_tokens, 120);
    assert_eq!(summary.by_model[1].output_tokens, 80);
    assert_eq!(summary.by_model[1].cache_read_tokens, 5);
    assert_eq!(summary.by_model[1].cache_creation_tokens, 3);
    assert_eq!(summary.by_model[1].thought_tokens, 10);
    assert_eq!(summary.by_model[1].total_tokens, 210);
    assert_eq!(summary.by_model[1].events, 2);
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/usage");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }

    // All query params in signature order, percent-encoded.
    let _ = rest
        .usage_summary(Some("sess/1"), Some(1000), Some(2000), Some("team a"))
        .await
        .expect("usage scoped");
    assert_eq!(
        state.last().uri,
        "/api/v1/usage?sessionId=sess%2F1&from=1000&to=2000&namespace=team%20a"
    );

    // Blank sessionId/namespace omitted; negative `from` still sent.
    let _ = rest
        .usage_summary(Some(""), Some(-5), None, Some("  "))
        .await
        .expect("usage from only");
    assert_eq!(state.last().uri, "/api/v1/usage?from=-5");

    // 400 invalid_query (from > to).
    let err = rest
        .usage_summary(None, Some(2000), Some(1000), None)
        .await
        .unwrap_err();
    match err {
        ClientError::Http {
            status,
            code,
            message,
        } => {
            assert_eq!(status, 400);
            assert_eq!(code.as_deref(), Some("invalid_query"));
            assert!(message.contains("from"), "{message}");
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // 404 session_not_found for an unknown/other-namespace sessionId.
    let err = rest
        .usage_summary(Some("missing"), None, None, None)
        .await
        .unwrap_err();
    assert_eq!(err.http_status(), Some(404));
    assert_eq!(err.code(), Some("session_not_found"));

    server.abort();
}

#[tokio::test]
async fn rest_client_devices_round_trip() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    let list = rest.list_devices().await.expect("list_devices");
    assert_eq!(list.devices.len(), 1);
    let dev = &list.devices[0];
    assert_eq!(dev.id, "dev_1");
    assert_eq!(dev.user_id.as_deref(), Some("usr_1"));
    assert_eq!(dev.platform, "ios");
    assert_eq!(dev.push_token, "tok-1");
    assert_eq!(dev.device_id.as_deref(), Some("phone-1"));
    assert_eq!(dev.created_at, 100);
    assert_eq!(dev.updated_at, Some(200));
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/devices");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }

    // register with deviceId; unwraps {"device": ...}.
    let device = rest
        .register_device("ios", "tok-9", Some("phone-9"))
        .await
        .expect("register_device");
    assert_eq!(device.id, "dev_new");
    assert_eq!(device.platform, "ios");
    assert_eq!(device.push_token, "tok-9");
    assert_eq!(device.device_id.as_deref(), Some("phone-9"));
    assert!(device.user_id.is_none());
    assert_eq!(device.created_at, 1_000);
    assert_eq!(device.updated_at, Some(2_000));
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/devices");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["platform"], "ios");
        assert_eq!(body["pushToken"], "tok-9");
        assert_eq!(body["deviceId"], "phone-9");
    }

    // register without deviceId (omitted -> null in the body).
    let device = rest
        .register_device("android", "tok-10", None)
        .await
        .expect("register_device minimal");
    assert!(device.device_id.is_none());
    {
        let rec = state.last();
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["platform"], "android");
        assert_eq!(body["pushToken"], "tok-10");
        assert!(body["deviceId"].is_null(), "body was {}", rec.body);
    }
    // Empty deviceId is treated as absent.
    let device = rest
        .register_device("android", "tok-11", Some(""))
        .await
        .expect("register_device empty deviceId");
    assert!(device.device_id.is_none());

    // 400 invalid_device -> Http{400, code:Some("invalid_device")}.
    let err = rest.register_device(" ", "tok", None).await.unwrap_err();
    match err {
        ClientError::Http {
            status,
            code,
            message,
        } => {
            assert_eq!(status, 400);
            assert_eq!(code.as_deref(), Some("invalid_device"));
            assert!(message.contains("platform"));
        }
        other => panic!("unexpected error: {other:?}"),
    }
    let err = rest.register_device("ios", "", None).await.unwrap_err();
    assert_eq!(err.http_status(), Some(400));
    assert_eq!(err.code(), Some("invalid_device"));

    // delete device: 204 No Content -> Ok.
    rest.delete_device("dev_1").await.expect("delete_device");
    {
        let rec = state.last();
        assert_eq!(rec.method, "DELETE");
        assert_eq!(rec.uri, "/api/v1/devices/dev_1");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        assert_eq!(rec.body, "");
    }
    // Device id path segment percent-encoded.
    rest.delete_device("dev/with space")
        .await
        .expect("delete encoded id");
    assert_eq!(state.last().uri, "/api/v1/devices/dev%2Fwith%20space");

    // 404 device_not_found.
    let err = rest.delete_device("missing").await.unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 404);
            assert_eq!(code.as_deref(), Some("device_not_found"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    server.abort();
}

#[tokio::test]
async fn rest_client_queue_round_trip() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    let queue = rest.get_queue("sess_1").await.expect("get_queue");
    assert_eq!(queue.items.len(), 1);
    let item = &queue.items[0];
    assert_eq!(item.client_message_id, "cm_q1");
    assert_eq!(item.command_id.as_deref(), Some("cmd_q1"));
    assert_eq!(item.prompt.as_deref(), Some("queued prompt"));
    assert_eq!(item.enqueued_at, 500);
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/queue");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }
    assert!(
        rest.get_queue("sess_empty_queue")
            .await
            .expect("empty queue")
            .items
            .is_empty()
    );
    let err = rest.get_queue("missing").await.unwrap_err();
    assert_eq!(err.http_status(), Some(404));
    assert_eq!(err.code(), Some("session_not_found"));

    // cancel.
    let action = rest
        .cancel_queued("sess_1", "cm_q1")
        .await
        .expect("cancel_queued");
    assert_eq!(action.client_message_id, "cm_q1");
    assert_eq!(action.state, "cancelled");
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/queue/cm_q1/cancel");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        assert_eq!(rec.body, "", "queue actions send no body");
    }
    // Session id + clientMessageId path segments percent-encoded.
    let action = rest
        .cancel_queued("sess/1", "cm/q 1")
        .await
        .expect("cancel encoded");
    assert_eq!(action.client_message_id, "cm/q 1");
    assert_eq!(action.state, "cancelled");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess%2F1/queue/cm%2Fq%201/cancel"
    );

    // steer.
    let action = rest
        .steer_queued("sess_1", "cm_q1")
        .await
        .expect("steer_queued");
    assert_eq!(action.client_message_id, "cm_q1");
    assert_eq!(action.state, "steered");
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/queue/cm_q1/steer");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        assert_eq!(rec.body, "", "queue actions send no body");
    }
    let action = rest
        .steer_queued("sess_1", "cm/q 1")
        .await
        .expect("steer encoded");
    assert_eq!(action.client_message_id, "cm/q 1");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_1/queue/cm%2Fq%201/steer"
    );

    // 409 not_queued -> Http{409, code:Some("not_queued")} (not RunnerUnavailable).
    for err in [
        rest.cancel_queued("sess_1", "cm_done").await.unwrap_err(),
        rest.steer_queued("sess_1", "cm_done").await.unwrap_err(),
    ] {
        assert!(!err.is_runner_unavailable());
        match err {
            ClientError::Http { status, code, .. } => {
                assert_eq!(status, 409);
                assert_eq!(code.as_deref(), Some("not_queued"));
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }
    // 404 queued_prompt_not_found.
    for err in [
        rest.cancel_queued("sess_1", "cm_unknown")
            .await
            .unwrap_err(),
        rest.steer_queued("sess_1", "cm_unknown").await.unwrap_err(),
    ] {
        match err {
            ClientError::Http { status, code, .. } => {
                assert_eq!(status, 404);
                assert_eq!(code.as_deref(), Some("queued_prompt_not_found"));
            }
            other => panic!("unexpected error: {other:?}"),
        }
    }
    // steer 409 runner_unavailable -> RunnerUnavailable.
    let err = rest.steer_queued("no-runner", "cm_q1").await.unwrap_err();
    assert!(matches!(err, ClientError::RunnerUnavailable { .. }));
    assert_eq!(err.http_status(), Some(409));
    // 404 session_not_found for cancel/steer.
    let err = rest.cancel_queued("missing", "cm_q1").await.unwrap_err();
    assert_eq!(err.http_status(), Some(404));
    assert_eq!(err.code(), Some("session_not_found"));

    server.abort();
}

#[tokio::test]
async fn rest_client_fetch_snapshot_round_trip() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    let snap = rest
        .fetch_snapshot("sess_snap", Some(50))
        .await
        .expect("fetch_snapshot");
    assert_eq!(snap.session.id, "sess_snap");
    assert_eq!(snap.session.title.as_deref(), Some("limit=50"));
    assert_eq!(snap.session.epoch, 2);
    assert_eq!(snap.cursor, EventCursor::new(2, 3));
    assert_eq!(snap.recent_events.len(), 3);
    assert_eq!(snap.recent_events[0].event_id, "evt_snap_1");
    assert_eq!(snap.recent_events[0].event_type(), "tool.started");
    assert_eq!(snap.recent_events[1].event_id, "evt_snap_2");
    assert_eq!(snap.recent_events[1].seq, Some(2));
    assert_eq!(snap.recent_events[2].event_id, "evt_snap_3");
    assert_eq!(snap.recent_events[2].seq, Some(3));
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_snap/snapshot?limit=50");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }
    // Serializes with camelCase `recentEvents`.
    let encoded = serde_json::to_value(&snap).unwrap();
    assert_eq!(encoded["cursor"]["epoch"], 2);
    assert_eq!(encoded["cursor"]["seq"], 3);
    assert_eq!(encoded["recentEvents"].as_array().unwrap().len(), 3);
    assert_eq!(encoded["session"]["id"], "sess_snap");

    // No limit -> no query param, hub default 200.
    let snap = rest
        .fetch_snapshot("sess_snap", None)
        .await
        .expect("fetch_snapshot default limit");
    assert_eq!(snap.session.title.as_deref(), Some("limit=200"));
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_snap/snapshot");

    // Path segment percent-encoded.
    let snap = rest
        .fetch_snapshot("sess/snap 1", Some(1))
        .await
        .expect("fetch encoded");
    assert_eq!(snap.session.id, "sess/snap 1");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess%2Fsnap%201/snapshot?limit=1"
    );

    // 404 session_not_found.
    let err = rest.fetch_snapshot("missing", None).await.unwrap_err();
    assert_eq!(err.http_status(), Some(404));
    assert_eq!(err.code(), Some("session_not_found"));

    server.abort();
}

#[tokio::test]
async fn berry_client_wraps_new_rest_endpoints() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    let res = client
        .search("hi", Some(2), Some("sess_1"))
        .await
        .expect("search");
    assert_eq!(res.messages[0].session_id, "sess_1");
    assert_eq!(
        state.last().uri,
        "/api/v1/search?q=hi&limit=2&sessionId=sess_1"
    );

    let res = client
        .search_session_messages("sess_1", "hi", Some(2))
        .await
        .expect("session search");
    assert_eq!(res.messages[0].message_id, "msg_s_hit");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_1/messages/search?q=hi&limit=2"
    );

    let usage = client
        .usage_summary(Some("sess_1"), Some(1000), Some(2000), Some("ns-a"))
        .await
        .expect("usage summary");
    assert_eq!(usage.events, 3);
    assert_eq!(usage.total_tokens, 225);
    assert_eq!(usage.by_model.len(), 2);
    assert_eq!(
        state.last().uri,
        "/api/v1/usage?sessionId=sess_1&from=1000&to=2000&namespace=ns-a"
    );

    let catalog = client.list_models(Some("claude")).await.expect("models");
    assert_eq!(catalog.models.len(), 2);
    assert_eq!(state.last().uri, "/api/v1/models?agent=claude");

    // B10c: machines + create session with the shell field subset.
    let machines = client.list_machines(None).await.expect("machines");
    assert_eq!(machines.machines.len(), 2);
    assert_eq!(machines.machines[0].id, "m_online");
    assert!(machines.machines[0].is_online());
    assert_eq!(state.last().uri, "/api/v1/machines");
    let machines_ns = client
        .list_machines(Some("team-a"))
        .await
        .expect("machines namespace");
    assert_eq!(machines_ns.machines.len(), 2);
    assert_eq!(state.last().uri, "/api/v1/machines?namespace=team-a");

    let created = client
        .create_session_for_machine(
            "m_online",
            "claude",
            Some("glm-5.4"),
            Some("/tmp/work"),
            Some("b10c"),
        )
        .await
        .expect("create_session_for_machine");
    assert_eq!(created.id, "sess_new");
    assert_eq!(created.machine_id.as_deref(), Some("m_online"));
    assert_eq!(created.model.as_deref(), Some("glm-5.4"));
    assert_eq!(state.last().method, "POST");
    assert_eq!(state.last().uri, "/api/v1/sessions");
    let body: Value = serde_json::from_str(&state.last().body).unwrap();
    assert_eq!(body["machineId"], "m_online");
    assert_eq!(body["agent"], "claude");
    assert_eq!(body["model"], "glm-5.4");
    assert_eq!(body["cwd"], "/tmp/work");
    assert_eq!(body["tag"], "b10c");

    let devices = client.list_devices().await.expect("devices");
    assert_eq!(devices.devices[0].id, "dev_1");
    assert_eq!(state.last().uri, "/api/v1/devices");

    let device = client
        .register_device("ios", "tok-9", Some("phone-9"))
        .await
        .expect("register");
    assert_eq!(device.id, "dev_new");
    assert_eq!(state.last().method, "POST");
    assert_eq!(state.last().uri, "/api/v1/devices");

    client.delete_device("dev_1").await.expect("delete");
    assert_eq!(state.last().method, "DELETE");
    assert_eq!(state.last().uri, "/api/v1/devices/dev_1");

    let queue = client.get_queue("sess_1").await.expect("queue");
    assert_eq!(queue.items.len(), 1);
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_1/queue");

    let action = client
        .cancel_queued("sess_1", "cm_q1")
        .await
        .expect("cancel queued");
    assert_eq!(action.state, "cancelled");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_1/queue/cm_q1/cancel"
    );

    let action = client
        .steer_queued("sess_1", "cm_q1")
        .await
        .expect("steer queued");
    assert_eq!(action.state, "steered");
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_1/queue/cm_q1/steer"
    );

    let snap = client
        .fetch_snapshot("sess_snap", Some(10))
        .await
        .expect("fetch snapshot");
    assert_eq!(snap.cursor, EventCursor::new(2, 3));
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_snap/snapshot?limit=10"
    );

    server.abort();
}

#[tokio::test]
async fn berry_client_sync_from_snapshot_replaces_state_and_seats_cursor() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    // Pre-existing stale state + resync flag for the same session.
    let stale: BerryEvent = serde_json::from_value(sample_event_delta(
        "sess_snap_sync",
        "evt_old",
        1,
        1,
        0,
        "stale",
    ))
    .unwrap();
    client.apply_event(&stale).await;
    client
        .handle_snapshot_required("sess_snap_sync", "event_gap")
        .await;
    {
        let view = client.session_view("sess_snap_sync").await.unwrap();
        assert!(view.needs_resync);
        assert_eq!(view.streams[0].text, "stale");
        assert_eq!(view.cursor, Some(EventCursor::new(1, 1)));
    }

    let seen: Arc<Mutex<Vec<ClientNotification>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    client.set_listener(move |notification| {
        sink.lock().unwrap().push(notification);
    });

    let applied = client
        .sync_from_snapshot("sess_snap_sync")
        .await
        .expect("sync_from_snapshot");
    assert_eq!(applied, 3);
    {
        let view = client.session_view("sess_snap_sync").await.unwrap();
        assert!(!view.needs_resync);
        assert_eq!(view.resync_reason, None);
        assert_eq!(view.epoch, 2);
        assert_eq!(view.cursor, Some(EventCursor::new(2, 3)));
        assert_eq!(view.last_seq, 3);
        assert_eq!(view.streams.len(), 1);
        assert_eq!(view.streams[0].text, "hello world");
        assert_eq!(view.tools.len(), 1);
        assert_eq!(view.tools[0].call_id, "call_1");
        assert_eq!(view.tools[0].name.as_deref(), Some("Read"));
        assert!(view.messages.is_empty(), "old state must be cleared");
    }
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_snap_sync/snapshot");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
    }
    {
        let got = seen.lock().unwrap();
        assert!(got.iter().any(|n| matches!(
            n,
            ClientNotification::StateChanges { changes }
                if changes
                    .iter()
                    .any(|c| matches!(c, StateChange::SnapshotApplied { epoch: 2, .. }))
        )));
        assert!(got.iter().any(|n| matches!(
            n,
            ClientNotification::StateChanges { changes }
                if changes
                    .iter()
                    .any(|c| matches!(c, StateChange::StreamDelta { .. }))
        )));
        assert!(got.iter().any(|n| matches!(
            n,
            ClientNotification::StateChanges { changes }
                if changes
                    .iter()
                    .any(|c| matches!(c, StateChange::ToolUpdated { .. }))
        )));
    }

    // Fetch failure propagates (404 session_not_found) without touching state.
    let err = client.sync_from_snapshot("missing").await.unwrap_err();
    assert_eq!(err.http_status(), Some(404));
    assert_eq!(err.code(), Some("session_not_found"));
    assert!(client.session_view("missing").await.is_none());

    server.abort();
}

#[tokio::test]
async fn berry_client_sync_from_snapshot_empty_events_seats_cursor() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    // Pre-existing stale event in an old epoch.
    let stale: BerryEvent = serde_json::from_value(sample_event_delta(
        "sess_snap_empty",
        "evt_old",
        1,
        1,
        0,
        "stale",
    ))
    .unwrap();
    client.apply_event(&stale).await;

    let applied = client
        .sync_from_snapshot("sess_snap_empty")
        .await
        .expect("sync empty snapshot");
    assert_eq!(applied, 0);
    let view = client.session_view("sess_snap_empty").await.unwrap();
    assert_eq!(view.epoch, 4);
    assert_eq!(view.cursor, Some(EventCursor::new(4, 9)));
    assert_eq!(view.last_seq, 9);
    assert!(!view.needs_resync);
    assert_eq!(view.resync_reason, None);
    assert!(view.messages.is_empty());
    assert!(view.streams.is_empty());
    assert!(view.tools.is_empty());
    assert_eq!(
        state.last().uri,
        "/api/v1/sessions/sess_snap_empty/snapshot"
    );

    // A subsequent live event at seq 10 continues from the seated cursor
    // without being treated as a gap.
    let next: BerryEvent = serde_json::from_value(sample_event_delta(
        "sess_snap_empty",
        "evt_next",
        4,
        10,
        0,
        "fresh",
    ))
    .unwrap();
    let changes = client.apply_event(&next).await;
    assert!(
        !changes
            .iter()
            .any(|c| matches!(c, StateChange::NeedsResync { .. }))
    );
    let view = client.session_view("sess_snap_empty").await.unwrap();
    assert_eq!(view.cursor, Some(EventCursor::new(4, 10)));
    assert_eq!(view.streams[0].text, "fresh");

    server.abort();
}

fn queued_event_value(session: &str, event_id: &str, seq: i64, cm: &str, text: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "eventId": event_id,
        "sessionId": session,
        "epoch": 1,
        "seq": seq,
        "timestamp": 5_000 + seq,
        "source": {"kind": "hub"},
        "channel": "state",
        "origin": "live",
        "payload": {
            "type": "prompt.queued",
            "clientMessageId": cm,
            "localId": cm,
            "text": text
        }
    })
}

#[tokio::test]
async fn berry_client_send_prompt_queued_does_not_duplicate_optimistic_message() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    // 1) REST 202 {state:"queued"} arrives first; optimistic row appears once.
    let ack = client
        .send_prompt("sess_queued", "queued hello", Some("cm_q"))
        .await
        .expect("queued ack");
    assert_eq!(ack.state, "queued");
    assert!(ack.is_queued());
    assert_eq!(ack.command_id, "cmd_generated");
    assert_eq!(ack.client_message_id.as_deref(), Some("cm_q"));
    {
        let view = client.session_view("sess_queued").await.unwrap();
        assert_eq!(view.messages.len(), 1);
        assert_eq!(view.messages[0].id, "cm_q");
        assert_eq!(view.messages[0].local_id.as_deref(), Some("cm_q"));
        assert_eq!(view.messages[0].text, "queued hello");
        assert!(view.prompts.is_empty(), "prompt state awaits prompt.queued");
    }

    // Then the hub's prompt.queued event lands (same clientMessageId + text).
    // The event's epoch (1) supersedes the local-only epoch 0, so the state
    // machine resets volatile state and `prompt.queued`'s text re-adds the
    // user row exactly once; either way the message appears a single time.
    let queued: BerryEvent = serde_json::from_value(queued_event_value(
        "sess_queued",
        "evt_pq",
        1,
        "cm_q",
        "queued hello",
    ))
    .unwrap();
    let changes = client.apply_event(&queued).await;
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::PromptUpdated { key, status: PromptStatus::Queued, .. } if key == "cm_q"
    )));
    {
        let view = client.session_view("sess_queued").await.unwrap();
        assert_eq!(view.messages.len(), 1, "still a single user message");
        assert_eq!(view.messages[0].id, "cm_q");
        assert_eq!(view.messages[0].local_id.as_deref(), Some("cm_q"));
        assert_eq!(view.messages[0].text, "queued hello");
        assert_eq!(view.prompts.len(), 1);
        assert_eq!(view.prompts[0].key, "cm_q");
        assert_eq!(view.prompts[0].status, PromptStatus::Queued);
        assert_eq!(view.prompts[0].text.as_deref(), Some("queued hello"));
        assert_eq!(view.cursor, Some(EventCursor::new(1, 1)));
    }

    // 2) Same epoch: prompt.queued upserts by clientMessageId, so an existing
    // optimistic row is neither replaced nor duplicated.
    let seed: BerryEvent = serde_json::from_value(queued_event_value(
        "sess_queued_same",
        "evt_seed",
        1,
        "cm_other",
        "older queued",
    ))
    .unwrap();
    client.apply_event(&seed).await;
    assert_eq!(
        client
            .session_view("sess_queued_same")
            .await
            .unwrap()
            .messages
            .len(),
        1
    );
    let ack = client
        .send_prompt("sess_queued_same", "same epoch", Some("cm_same"))
        .await
        .expect("queued ack same epoch");
    assert_eq!(ack.state, "queued");
    assert!(ack.is_queued());
    assert_eq!(
        client
            .session_view("sess_queued_same")
            .await
            .unwrap()
            .messages
            .len(),
        2,
        "optimistic row added before the event"
    );
    let queued_same: BerryEvent = serde_json::from_value(queued_event_value(
        "sess_queued_same",
        "evt_same",
        2,
        "cm_same",
        "same epoch",
    ))
    .unwrap();
    let changes = client.apply_event(&queued_same).await;
    assert!(
        !changes
            .iter()
            .any(|c| matches!(c, StateChange::UserMessage { .. })),
        "same-epoch prompt.queued dedupes the optimistic row by clientMessageId"
    );
    assert!(changes.iter().any(|c| matches!(
        c,
        StateChange::PromptUpdated { key, status: PromptStatus::Queued, .. } if key == "cm_same"
    )));
    {
        let view = client.session_view("sess_queued_same").await.unwrap();
        assert_eq!(view.messages.len(), 2, "one row per prompt, no duplicate");
        assert_eq!(view.messages[0].id, "cm_other");
        assert_eq!(view.messages[1].id, "cm_same");
        assert_eq!(view.messages[1].text, "same epoch");
        assert_eq!(view.prompts.len(), 2);
        assert_eq!(view.cursor, Some(EventCursor::new(1, 2)));
    }

    // 3) Reverse order: prompt.queued lands first, REST ack second. The
    // optimistic upsert sees the event's row and emits no change/notification.
    let queued2: BerryEvent = serde_json::from_value(queued_event_value(
        "sess_queued2",
        "evt_pq2",
        1,
        "cm_q2",
        "second queued",
    ))
    .unwrap();
    client.apply_event(&queued2).await;
    {
        let view = client.session_view("sess_queued2").await.unwrap();
        assert_eq!(view.messages.len(), 1);
        assert_eq!(view.messages[0].text, "second queued");
    }
    let mut rx = client.subscribe_notifications();
    let ack = client
        .send_prompt("sess_queued2", "second queued", Some("cm_q2"))
        .await
        .expect("queued ack 2");
    assert_eq!(ack.state, "queued");
    assert!(ack.is_queued());
    assert!(
        matches!(
            rx.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Empty)
        ),
        "deduped optimistic upsert emits no StateChanges notification"
    );
    {
        let view = client.session_view("sess_queued2").await.unwrap();
        assert_eq!(
            view.messages.len(),
            1,
            "prompt.queued + optimistic ack must not duplicate"
        );
        assert_eq!(view.messages[0].text, "second queued");
        assert_eq!(view.prompts.len(), 1);
        assert_eq!(view.prompts[0].key, "cm_q2");
        assert_eq!(view.prompts[0].status, PromptStatus::Queued);
    }

    // REST bodies carried the prompt and the clientMessageId.
    let reqs = state.requests_matching("POST", "/prompt");
    assert_eq!(reqs.len(), 3);
    for (rec, expected) in reqs.iter().zip([
        ("queued hello", "cm_q"),
        ("same epoch", "cm_same"),
        ("second queued", "cm_q2"),
    ]) {
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["prompt"], expected.0);
        assert_eq!(body["clientMessageId"], expected.1);
        assert!(body.get("commandId").is_none(), "commandId omitted");
    }

    server.abort();
}

// ---------------------------------------------------------------------------
// Question answer tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rest_client_respond_question_round_trip_and_error_mapping() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base.clone(), Some("test-token".to_string()));

    // Full body: answers + commandId (camelCase), path + auth.
    let resp = rest
        .respond_question(
            "sess_1",
            "q-42",
            Some(json!({"choice": "A"})),
            Some("cmd_q"),
        )
        .await
        .expect("respond_question");
    assert_eq!(resp.command_id, "cmd_q");
    assert_eq!(resp.state, "dispatched");
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/questions/q-42");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["commandId"], "cmd_q");
        assert_eq!(body["answers"], json!({"choice": "A"}));
    }

    // Optional fields omitted (decline); requestId percent-encoded as one segment.
    let resp = rest
        .respond_question("sess_1", "q/with space", None, None)
        .await
        .expect("respond_question minimal");
    assert_eq!(resp.command_id, "cmd_question_generated");
    {
        let rec = state.last();
        assert_eq!(
            rec.uri,
            "/api/v1/sessions/sess_1/questions/q%2Fwith%20space"
        );
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(
            body,
            json!({"answers": null}),
            "decline sends answers: null"
        );
    }

    // 409 runner_unavailable -> RunnerUnavailable.
    let err = rest
        .respond_question("no-runner", "q-1", Some(json!({"choice": "A"})), None)
        .await
        .unwrap_err();
    assert!(matches!(err, ClientError::RunnerUnavailable { .. }));
    assert_eq!(err.http_status(), Some(409));

    // 404 session_not_found -> Http.
    let err = rest
        .respond_question("missing", "q-1", None, None)
        .await
        .unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 404);
            assert_eq!(code.as_deref(), Some("session_not_found"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // BerryClient wrapper forwards to the same endpoint.
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));
    let resp = client
        .respond_question(
            "sess_1",
            "q-99",
            Some(json!({"choice": "B"})),
            Some("cmd_x"),
        )
        .await
        .expect("client respond_question");
    assert_eq!(resp.command_id, "cmd_x");
    assert_eq!(resp.state, "dispatched");
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_1/questions/q-99");
    let body: Value = serde_json::from_str(&state.last().body).unwrap();
    assert_eq!(body["answers"], json!({"choice": "B"}));

    server.abort();
}

// ---------------------------------------------------------------------------
// Fork / rewind tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn rest_client_fork_rewind_round_trip_and_error_mapping() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base.clone(), Some("test-token".to_string()));

    // Full fork request: path, auth, camelCase body, decoded session.
    let session = rest
        .fork_session("sess_1", Some(2), Some("branch"), Some("sess_fork"))
        .await
        .expect("fork_session");
    assert_eq!(session.id, "sess_fork");
    assert_eq!(session.epoch, 0);
    assert_eq!(session.last_seq, 2);
    assert_eq!(session.tag.as_deref(), Some("branch"));
    assert_eq!(session.metadata.as_ref().unwrap()["forkedFrom"], "sess_1");
    assert_eq!(session.metadata.as_ref().unwrap()["forkedAtSeq"], 2);
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_1/fork");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["uptoSeq"], 2);
        assert_eq!(body["tag"], "branch");
        assert_eq!(body["newId"], "sess_fork");
    }

    // Minimal fork: omitted parameters serialize as null; path id is
    // percent-encoded as one segment.
    let session = rest
        .fork_session("sess/1", None, None, None)
        .await
        .expect("minimal fork");
    assert_eq!(session.id, "sess_forked");
    assert_eq!(session.epoch, 0);
    assert_eq!(session.last_seq, 5);
    {
        let rec = state.last();
        assert_eq!(rec.uri, "/api/v1/sessions/sess%2F1/fork");
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert!(body["uptoSeq"].is_null());
        assert!(body["tag"].is_null());
        assert!(body["newId"].is_null());
    }

    // Error mapping: 404 missing, 409 conflict, 400 out-of-range.
    let err = rest
        .fork_session("missing", None, None, None)
        .await
        .unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 404);
            assert_eq!(code.as_deref(), Some("session_not_found"));
        }
        other => panic!("unexpected error: {other:?}"),
    }
    let err = rest
        .fork_session("sess_1", Some(2), None, Some("conflict"))
        .await
        .unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 409);
            assert_eq!(code.as_deref(), Some("conflict"));
        }
        other => panic!("unexpected error: {other:?}"),
    }
    let err = rest
        .fork_session("sess_1", Some(6), None, None)
        .await
        .unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 400);
            assert_eq!(code.as_deref(), Some("invalid_request"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // Rewind request + decoded result.
    let session = rest
        .rewind_session("sess_snap", 5)
        .await
        .expect("rewind_session");
    assert_eq!(session.id, "sess_snap");
    assert_eq!(session.epoch, 3);
    assert_eq!(session.last_seq, 0);
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_snap/rewind");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body, json!({"toSeq": 5}));
    }

    // Error mapping: 404 missing, 409 turn_active, 400 invalid toSeq.
    let err = rest.rewind_session("missing", 1).await.unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 404);
            assert_eq!(code.as_deref(), Some("session_not_found"));
        }
        other => panic!("unexpected error: {other:?}"),
    }
    let err = rest.rewind_session("busy", 1).await.unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 409);
            assert_eq!(code.as_deref(), Some("turn_active"));
        }
        other => panic!("unexpected error: {other:?}"),
    }
    let err = rest.rewind_session("sess_1", -1).await.unwrap_err();
    match err {
        ClientError::Http { status, code, .. } => {
            assert_eq!(status, 400);
            assert_eq!(code.as_deref(), Some("invalid_request"));
        }
        other => panic!("unexpected error: {other:?}"),
    }

    // BerryClient wrappers forward to the same endpoints.
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));
    let session = client
        .fork_session("sess_1", Some(3), Some("from-client"), Some("sess_c"))
        .await
        .expect("client fork_session");
    assert_eq!(session.id, "sess_c");
    assert_eq!(session.last_seq, 3);
    assert_eq!(session.tag.as_deref(), Some("from-client"));
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_1/fork");
    let body: Value = serde_json::from_str(&state.last().body).unwrap();
    assert_eq!(body["uptoSeq"], 3);
    assert_eq!(body["newId"], "sess_c");

    let session = client
        .rewind_session("sess_1", 1)
        .await
        .expect("client rewind_session");
    assert_eq!(session.epoch, 3);
    assert_eq!(session.last_seq, 0);
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_1/rewind");
    let body: Value = serde_json::from_str(&state.last().body).unwrap();
    assert_eq!(body, json!({"toSeq": 1}));

    server.abort();
}

// ---------------------------------------------------------------------------
// B6f/B6h: snapshot `state` projection + mode / goal / plan response endpoints
// ---------------------------------------------------------------------------

fn goal_req(command: &str) -> GoalCommandRequest {
    GoalCommandRequest {
        command: command.to_string(),
        objective: None,
        token_budget: None,
        command_id: None,
    }
}

fn http_err(err: ClientError) -> (u16, Option<String>) {
    match err {
        ClientError::Http { status, code, .. } => (status, code),
        other => panic!("expected ClientError::Http, got {other:?}"),
    }
}

#[tokio::test]
async fn rest_client_mode_goal_plan_round_trip_against_fake_hub() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base.clone(), Some("test-token".to_string()));

    // ---- POST /mode -------------------------------------------------------
    let resp = rest
        .set_session_mode(
            "sess_mode",
            SetSessionModeRequest {
                permission_mode: Some("acceptEdits".to_string()),
                interaction_mode: Some("default".to_string()),
                command_id: Some("cmd_m1".to_string()),
            },
        )
        .await
        .expect("set_session_mode");
    assert_eq!(resp.command_id, "cmd_m1");
    assert!(resp.dispatched);
    assert_eq!(resp.session.id, "sess_mode");
    assert_eq!(resp.session.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(resp.session.interaction_mode.as_deref(), Some("default"));
    assert_eq!(resp.mode.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(resp.mode.interaction_mode.as_deref(), Some("default"));
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_mode/mode");
        assert_eq!(rec.auth.as_deref(), Some("Bearer test-token"));
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(
            body,
            json!({
                "permissionMode": "acceptEdits",
                "interactionMode": "default",
                "commandId": "cmd_m1"
            })
        );
    }
    // Optional fields are omitted when None? They serialize as null; the hub
    // treats null as absent.
    rest.set_session_mode(
        "sess_mode",
        SetSessionModeRequest {
            permission_mode: Some("plan".to_string()),
            ..Default::default()
        },
    )
    .await
    .expect("mode single axis");
    let body: Value = serde_json::from_str(&state.last().body).unwrap();
    assert_eq!(body["permissionMode"], "plan");
    assert!(body["interactionMode"].is_null());

    // 400 invalid_permission_mode / invalid_interaction_mode / invalid_request.
    let (status, code) = http_err(
        rest.set_session_mode(
            "sess_mode",
            SetSessionModeRequest {
                permission_mode: Some("bogus".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err(),
    );
    assert_eq!(
        (status, code.as_deref()),
        (400, Some("invalid_permission_mode"))
    );
    let (status, code) = http_err(
        rest.set_session_mode(
            "sess_mode",
            SetSessionModeRequest {
                interaction_mode: Some("bogus".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err(),
    );
    assert_eq!(
        (status, code.as_deref()),
        (400, Some("invalid_interaction_mode"))
    );
    let (status, code) = http_err(
        rest.set_session_mode("sess_mode", SetSessionModeRequest::default())
            .await
            .unwrap_err(),
    );
    assert_eq!((status, code.as_deref()), (400, Some("invalid_request")));

    // 409 machine_capability_mismatch / 404 session_not_found.
    let (status, code) = http_err(
        rest.set_session_mode(
            "mismatch",
            SetSessionModeRequest {
                permission_mode: Some("yolo".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err(),
    );
    assert_eq!(
        (status, code.as_deref()),
        (409, Some("machine_capability_mismatch"))
    );
    let (status, code) = http_err(
        rest.set_session_mode(
            "missing",
            SetSessionModeRequest {
                permission_mode: Some("plan".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err(),
    );
    assert_eq!((status, code.as_deref()), (404, Some("session_not_found")));

    // 401 unauthorized (no bearer token).
    let no_auth = RestClient::new(base.clone(), None);
    let err = no_auth
        .set_session_mode(
            "sess_mode",
            SetSessionModeRequest {
                permission_mode: Some("plan".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(err.is_unauthorized());
    assert_eq!(err.code(), Some("unauthorized"));

    // ---- POST /goal -------------------------------------------------------
    let resp = rest
        .goal_command(
            "sess_goal",
            GoalCommandRequest {
                command: "set".to_string(),
                objective: Some("ship B6f".to_string()),
                token_budget: Some(500),
                command_id: Some("cmd_g1".to_string()),
            },
        )
        .await
        .expect("goal set");
    assert_eq!(resp.command_id, "cmd_g1");
    assert_eq!(resp.command, "set");
    assert_eq!(resp.state, "dispatched");
    assert_eq!(resp.goal.as_ref().unwrap().objective, "ship B6f");
    assert_eq!(resp.goal.as_ref().unwrap().token_budget, Some(500));
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_goal/goal");
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["command"], "set");
        assert_eq!(body["objective"], "ship B6f");
        assert_eq!(body["tokenBudget"], 500);
        assert_eq!(body["commandId"], "cmd_g1");
    }
    let resp = rest
        .goal_command("sess_goal", goal_req("show"))
        .await
        .expect("goal show");
    assert_eq!(resp.state, "locally_executed");
    assert_eq!(resp.goal.as_ref().unwrap().goal_id, "g_snap");
    let resp = rest
        .goal_command("sess_goal", goal_req("clear"))
        .await
        .expect("goal clear");
    assert!(resp.goal.is_none());

    // 400 missing objective, 409 turn_active / goal_conflict / goal_not_found,
    // 409 runner_unavailable (mapped) and 404 session_not_found.
    let (status, code) = http_err(
        rest.goal_command("sess_goal", goal_req("set"))
            .await
            .unwrap_err(),
    );
    assert_eq!((status, code.as_deref()), (400, Some("invalid_request")));
    for (sid, expected) in [
        ("busy", "turn_active"),
        ("conflict", "goal_conflict"),
        ("no-goal", "goal_not_found"),
    ] {
        let (status, code) = http_err(rest.goal_command(sid, goal_req("pause")).await.unwrap_err());
        assert_eq!((status, code.as_deref()), (409, Some(expected)));
    }
    let err = rest
        .goal_command("no-runner", goal_req("clear"))
        .await
        .unwrap_err();
    assert!(err.is_runner_unavailable());
    assert_eq!(err.http_status(), Some(409));
    let (status, code) = http_err(
        rest.goal_command("missing", goal_req("show"))
            .await
            .unwrap_err(),
    );
    assert_eq!((status, code.as_deref()), (404, Some("session_not_found")));
    let err = no_auth
        .goal_command("sess_goal", goal_req("show"))
        .await
        .unwrap_err();
    assert!(err.is_unauthorized());

    // ---- POST /plan/approve ----------------------------------------------
    let resp = rest
        .respond_plan(
            "sess_plan",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "approve".to_string(),
                feedback: None,
                command_id: Some("cmd_p1".to_string()),
            },
        )
        .await
        .expect("plan approve");
    assert_eq!(resp.command_id, "cmd_p1");
    assert_eq!(resp.plan_id, "p1");
    assert_eq!(resp.decision, "approve");
    assert_eq!(resp.state, "dispatched");
    assert_eq!(
        resp.plan.as_ref().unwrap().status.as_deref(),
        Some("approved")
    );
    assert_eq!(resp.event_ids, vec!["evt_plan_updated"]);
    {
        let rec = state.last();
        assert_eq!(rec.method, "POST");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_plan/plan/approve");
        let body: Value = serde_json::from_str(&rec.body).unwrap();
        assert_eq!(body["planId"], "p1");
        assert_eq!(body["decision"], "approve");
        assert_eq!(body["commandId"], "cmd_p1");
        assert!(body["feedback"].is_null());
    }
    let resp = rest
        .respond_plan(
            "sess_plan",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "reject".to_string(),
                feedback: Some("too risky".to_string()),
                command_id: None,
            },
        )
        .await
        .expect("plan reject");
    assert_eq!(resp.decision, "reject");
    assert_eq!(
        resp.plan.as_ref().unwrap().status.as_deref(),
        Some("rejected")
    );
    let body: Value = serde_json::from_str(&state.last().body).unwrap();
    assert_eq!(body["feedback"], "too risky");

    // 400 invalid decision, 409 stale_plan / plan_not_proposed / plan_resolved,
    // 409 runner_unavailable, 404, 401.
    let (status, code) = http_err(
        rest.respond_plan(
            "sess_plan",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "maybe".to_string(),
                feedback: None,
                command_id: None,
            },
        )
        .await
        .unwrap_err(),
    );
    assert_eq!((status, code.as_deref()), (400, Some("invalid_request")));
    for (sid, expected) in [
        ("stale", "stale_plan"),
        ("not-proposed", "plan_not_proposed"),
        ("resolved", "plan_resolved"),
    ] {
        let (status, code) = http_err(
            rest.respond_plan(
                sid,
                PlanResponseRequest {
                    plan_id: "p1".to_string(),
                    decision: "approve".to_string(),
                    feedback: None,
                    command_id: None,
                },
            )
            .await
            .unwrap_err(),
        );
        assert_eq!((status, code.as_deref()), (409, Some(expected)));
    }
    let err = rest
        .respond_plan(
            "no-runner",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "approve".to_string(),
                feedback: None,
                command_id: None,
            },
        )
        .await
        .unwrap_err();
    assert!(err.is_runner_unavailable());
    let (status, code) = http_err(
        rest.respond_plan(
            "missing",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "approve".to_string(),
                feedback: None,
                command_id: None,
            },
        )
        .await
        .unwrap_err(),
    );
    assert_eq!((status, code.as_deref()), (404, Some("session_not_found")));
    let err = no_auth
        .respond_plan(
            "sess_plan",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "approve".to_string(),
                feedback: None,
                command_id: None,
            },
        )
        .await
        .unwrap_err();
    assert!(err.is_unauthorized());

    server.abort();
}

#[tokio::test]
async fn berry_client_wraps_mode_goal_plan_commands() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    let resp = client
        .set_session_mode(
            "sess_mode",
            SetSessionModeRequest {
                permission_mode: Some("acceptEdits".to_string()),
                interaction_mode: None,
                command_id: None,
            },
        )
        .await
        .expect("client set_session_mode");
    assert_eq!(resp.session.id, "sess_mode");
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_mode/mode");

    let resp = client
        .goal_command("sess_goal", goal_req("resume"))
        .await
        .expect("client goal_command");
    assert_eq!(resp.command, "resume");
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_goal/goal");

    let resp = client
        .respond_plan(
            "sess_plan",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "approve".to_string(),
                feedback: None,
                command_id: None,
            },
        )
        .await
        .expect("client respond_plan");
    assert_eq!(resp.plan_id, "p1");
    assert_eq!(state.last().uri, "/api/v1/sessions/sess_plan/plan/approve");

    // Errors propagate unchanged through BerryClient.
    let err = client
        .respond_plan(
            "no-runner",
            PlanResponseRequest {
                plan_id: "p1".to_string(),
                decision: "approve".to_string(),
                feedback: None,
                command_id: None,
            },
        )
        .await
        .unwrap_err();
    assert!(err.is_runner_unavailable());

    server.abort();
}

#[tokio::test]
async fn rest_client_fetch_snapshot_parses_state_and_session_modes() {
    let (base, state, server) = spawn_fake_hub().await;
    let rest = RestClient::new(base, Some("test-token".to_string()));

    let snap = rest
        .fetch_snapshot("sess_snap_state", Some(50))
        .await
        .expect("fetch snapshot with state");
    assert_eq!(snap.session.id, "sess_snap_state");
    assert_eq!(snap.session.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(snap.session.interaction_mode.as_deref(), Some("default"));
    assert_eq!(snap.cursor, EventCursor::new(2, 3));
    assert_eq!(snap.recent_events.len(), 3);
    let projected = snap.state.as_ref().expect("state projection parsed");
    assert_eq!(projected.state.as_deref(), Some("running"));
    assert_eq!(
        projected
            .mode
            .as_ref()
            .and_then(|m| m.permission_mode.as_deref()),
        Some("acceptEdits")
    );
    assert_eq!(projected.goal.as_ref().unwrap().goal_id, "g_snap");
    assert_eq!(projected.goal_commands.len(), 1);
    assert_eq!(projected.goal_commands[0].action, "set");
    assert_eq!(projected.plan.as_ref().unwrap().plan_id, "p_snap");
    assert_eq!(projected.workflows.len(), 1);
    assert_eq!(projected.background.len(), 1);
    assert_eq!(projected.subagents.len(), 1);
    assert_eq!(projected.pending_permissions.len(), 1);
    assert_eq!(projected.questions.len(), 1);
    assert_eq!(
        projected.usage.as_ref().unwrap().model.as_deref(),
        Some("glm-5.4")
    );
    assert_eq!(projected.usage_round_summaries.len(), 1);
    assert_eq!(projected.rate_limit, Some(json!({"remaining": 42})));
    assert_eq!(projected.active_turn.as_ref().unwrap().turn_id, "turn_2");
    assert_eq!(projected.turns.len(), 1);
    assert_eq!(projected.errors.len(), 1);
    assert_eq!(projected.notices.len(), 1);
    assert_eq!(projected.compactions.len(), 1);
    assert_eq!(projected.prompts.len(), 1);
    assert_eq!(
        projected.waiting.as_ref().unwrap().reason,
        Some(berry_protocol::PromptWaitReason::Unknown)
    );
    assert_eq!(projected.tools.len(), 1);
    assert_eq!(projected.images.len(), 1);
    assert_eq!(projected.diffs.len(), 1);

    // Serializes with camelCase field names (store projection shape).
    let encoded = serde_json::to_value(&snap).unwrap();
    assert_eq!(encoded["session"]["permissionMode"], "acceptEdits");
    assert_eq!(encoded["session"]["interactionMode"], "default");
    assert_eq!(encoded["state"]["goalCommands"][0]["action"], "set");
    assert_eq!(encoded["state"]["activeTurn"]["turnId"], "turn_2");
    assert_eq!(
        encoded["state"]["pendingPermissions"][0]["requestId"],
        "perm_snap"
    );
    assert_eq!(encoded["state"]["usageRoundSummaries"][0]["round"], 1);
    assert_eq!(encoded["state"]["rateLimit"]["remaining"], 42);
    assert_eq!(encoded["state"]["goal"]["objective"], "ship B6f");

    // Older hub without `state` -> None (backward compatible).
    let snap = rest
        .fetch_snapshot("sess_snap", Some(50))
        .await
        .expect("fetch snapshot without state");
    assert!(snap.state.is_none());
    let rec = state.last();
    assert_eq!(rec.uri, "/api/v1/sessions/sess_snap/snapshot?limit=50");

    server.abort();
}

#[tokio::test]
async fn berry_client_sync_from_snapshot_overlays_state_projection_and_later_events_apply() {
    let (base, state, server) = spawn_fake_hub().await;
    let client = BerryClient::new(BerryClientConfig::new(
        base,
        "ws://127.0.0.1:1/ws/v1/client",
        Some("test-token".to_string()),
    ));

    let applied = client
        .sync_from_snapshot("sess_snap_state")
        .await
        .expect("sync_from_snapshot with state");
    assert_eq!(applied, 3);
    {
        let rec = state.last();
        assert_eq!(rec.method, "GET");
        assert_eq!(rec.uri, "/api/v1/sessions/sess_snap_state/snapshot");
    }

    let view = client.session_view("sess_snap_state").await.unwrap();
    assert!(!view.needs_resync);
    assert_eq!(view.epoch, 2);
    assert_eq!(view.cursor, Some(EventCursor::new(2, 3)));
    assert_eq!(view.last_seq, 3);
    // Title from the snapshot's SessionDto (not present in `state`).
    assert_eq!(view.title.as_deref(), Some("limit=200"));
    // Timeline derived from `recentEvents` replay is preserved (streams are
    // not part of the hub projection).
    assert_eq!(view.streams.len(), 1);
    assert_eq!(view.streams[0].text, "hello world");
    // Derived fields come from the snapshot `state` baseline.
    assert_eq!(view.state.as_deref(), Some("running"));
    let mode = view.mode.as_ref().expect("mode from state");
    assert_eq!(mode.permission_mode.as_deref(), Some("acceptEdits"));
    assert_eq!(mode.interaction_mode.as_deref(), Some("default"));
    assert_eq!(view.goal.as_ref().unwrap().objective, "ship B6f");
    assert_eq!(view.goal_commands.len(), 1);
    assert_eq!(view.plan.as_ref().unwrap().plan_id, "p_snap");
    assert_eq!(view.workflows.len(), 1);
    assert_eq!(view.background.len(), 1);
    assert_eq!(view.background[0].needs_user_action, Some(true));
    assert_eq!(view.subagents.len(), 1);
    assert_eq!(view.pending_permissions.len(), 1);
    assert_eq!(view.questions.len(), 1);
    assert_eq!(view.usage.as_ref().unwrap().input_tokens, 10);
    assert_eq!(view.usage_round_summaries.len(), 1);
    assert_eq!(view.rate_limit, Some(json!({"remaining": 42})));
    assert_eq!(view.active_turn.as_ref().unwrap().turn_id, "turn_2");
    assert_eq!(view.turns.len(), 1);
    assert_eq!(view.errors.len(), 1);
    assert_eq!(view.notices.len(), 1);
    assert_eq!(view.compactions.len(), 1);
    assert_eq!(view.prompts.len(), 1);
    assert_eq!(view.prompts[0].status, PromptStatus::Queued);
    assert!(view.waiting.as_ref().unwrap().waiting);
    assert_eq!(view.tools.len(), 1);
    assert_eq!(view.tools[0].call_id, "call_snap");
    assert_eq!(view.images.len(), 1);
    assert_eq!(view.diffs.len(), 1);

    // A live event after the snapshot cursor applies on top of the baseline.
    let live: BerryEvent = serde_json::from_value(json!({
        "schemaVersion": 1,
        "eventId": "evt_live_goal",
        "sessionId": "sess_snap_state",
        "epoch": 2,
        "seq": 4,
        "timestamp": 2_004,
        "source": {"kind": "agent", "agent": "claude"},
        "channel": "transcript",
        "origin": "live",
        "payload": {
            "type": "plan.updated",
            "plan": {"planId": "p_snap", "kind": "proposed_plan", "status": "approved", "markdown": "# Plan"}
        }
    }))
    .unwrap();
    let changes = client.apply_event(&live).await;
    assert!(
        !changes
            .iter()
            .any(|c| matches!(c, StateChange::NeedsResync { .. })),
        "no seq gap after snapshot cursor"
    );
    let view = client.session_view("sess_snap_state").await.unwrap();
    assert_eq!(
        view.plan.as_ref().unwrap().status.as_deref(),
        Some("approved")
    );
    assert_eq!(view.goal.as_ref().unwrap().objective, "ship B6f");
    assert_eq!(view.workflows.len(), 1);
    assert_eq!(view.streams[0].text, "hello world");
    assert_eq!(view.cursor, Some(EventCursor::new(2, 4)));

    // apply_snapshot_state can also overlay directly (e.g. FFI / wasm path).
    let snapshot_state: SnapshotState = serde_json::from_value(json!({
        "goal": {"goalId": "g2", "objective": "manual overlay", "status": "paused"}
    }))
    .unwrap();
    let changes = client
        .apply_snapshot_state("sess_snap_state", &snapshot_state)
        .await;
    assert!(matches!(
        changes.first(),
        Some(StateChange::SnapshotApplied { .. })
    ));
    let view = client.session_view("sess_snap_state").await.unwrap();
    assert_eq!(view.goal.as_ref().unwrap().goal_id, "g2");
    assert_eq!(
        view.workflows.len(),
        0,
        "absent arrays in projection are empty"
    );
    assert_eq!(view.streams[0].text, "hello world", "timeline preserved");

    server.abort();
}
