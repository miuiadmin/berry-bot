//! Hub HTTP & JSON-RPC 2.0 surface for the unified `berry-mcp` registry and
//! fail-closed capability gateway (P0 S-01 / A-01).
//!
//! Security invariants:
//! - Session identity (`SessionKind`, `session_id`, `namespace`) is derived
//!   strictly from the authenticated server-side [`Caller`] token — NEVER from
//!   caller-supplied HTTP headers (`x-berry-session-kind`, `x-berry-session-id`,
//!   or `x-berry-approval-granted`).
//! - Approvals for `Prompt` / `HubEnforcedPrompt` tools are verified against
//!   one-shot server-side grants minted only by authenticated human callers via
//!   `POST /api/v1/mcp/approvals` (refuses both `session-tools` and `bot-tools`).
//! - Every session lookup passes `fetch_session_for_caller` (namespace-scoped).
//! - `change_title` emits `session.title.changed`; `notify` redacts secrets and
//!   routes via `Sinks::NoServerChan` (D1 / owner-5).

use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use berry_mcp::{ApprovalPolicy, CapabilitySet, ExecutionSite, SessionKind};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::{Caller, bearer_from_headers, refuse_tool_tokens, resolve_caller};
use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, parse_json, require_client};
use crate::state::AppState;

const DEFAULT_APPROVAL_TTL_MS: i64 = 60_000;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/mcp/catalog", axum::routing::get(get_mcp_catalog))
        .route(
            "/api/v1/mcp/approvals",
            axum::routing::post(grant_mcp_approval),
        )
        .route("/api/v1/mcp", axum::routing::post(handle_mcp_rpc))
        .route("/api/v1/tools/call", axum::routing::post(handle_tool_call))
        .route(
            "/api/v1/tools/catalog",
            axum::routing::get(get_tools_catalog),
        )
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolCallRequest {
    tool: String,
    #[serde(default)]
    args: Value,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
}

/// Returns `true` when peer tools (`list_peers`, `inspect_peer`, `ping_peer`,
/// `spawn_peer`) are disabled for this session kind via `BERRY_DISABLE_PEER_TOOLS`
/// or Hub `hub_settings.disablePeerTools` (`HB-P2`). Bot Home sessions remain
/// exempt so bots can still manage worker sessions.
async fn peer_tools_disabled(state: &AppState, kind: SessionKind) -> bool {
    if kind == SessionKind::BotHome {
        return false;
    }
    if std::env::var("BERRY_DISABLE_PEER_TOOLS")
        .ok()
        .is_some_and(|v| matches!(v.trim(), "1" | "true" | "TRUE" | "yes"))
    {
        return true;
    }
    if let Ok(Some(row)) = state.store.get_hub_setting("disablePeerTools").await {
        return row.value.as_bool().unwrap_or(false);
    }
    false
}

fn is_peer_tool(name: &str) -> bool {
    matches!(
        name,
        "list_peers" | "inspect_peer" | "ping_peer" | "spawn_peer"
    )
}

/// `GET /api/v1/tools/catalog` (Berry 2.1 `2.1-W2-01` CLI-First) — returns the
/// caller-visible tool catalog dynamically pruned to the authenticated caller's
/// `SessionKind` and `CapabilitySet` so `berry --help` only shows reachable tools.
async fn get_tools_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_caller(&state, bearer_from_headers(&headers).as_deref()).await?;
    let (kind, bound_session_id) = resolve_mcp_identity(&caller, &Value::Null);
    let caps = CapabilitySet::for_session_kind(kind);
    let peers_disabled = peer_tools_disabled(&state, kind).await;
    let tools: Vec<Value> = berry_mcp::tools_for_session(kind, &caps)
        .into_iter()
        .filter(|spec| !(peers_disabled && is_peer_tool(spec.name)))
        .map(|spec| {
            json!({
                "name": spec.name,
                "description": spec.description,
                "executionSite": format!("{:?}", spec.site),
                "approval": format!("{:?}", spec.approval_for(kind)),
                "inputSchema": spec.input_schema(),
            })
        })
        .collect();
    Ok(Json(json!({
        "sessionKind": format!("{kind:?}"),
        "boundSessionId": bound_session_id,
        "tools": tools,
    })))
}

/// `POST /api/v1/tools/call` (Berry 2.1 `2.1-W2-01` Pure CLI-First Single Tool
/// Execution Surface) — shares the exact same fail-closed identity, capability
/// matrix, and `args_sha256`-bound two-phase async approval contract as the
/// unified `berry-tools` registry, returning `202 pending_approval` immediately
/// when human approval is required so CLI callers never hit Bash timeouts.
async fn handle_tool_call(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<ToolCallRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let caller = resolve_caller(&state, bearer_from_headers(&headers).as_deref()).await?;
    let req = parse_json(body)?;
    let tool_name = req.tool.trim().to_string();
    if tool_name.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "tool name must not be empty",
        ));
    }
    let args = if req.args.is_null() {
        json!({})
    } else {
        req.args
    };
    let synthetic_params = json!({
        "name": &tool_name,
        "arguments": &args,
        "sessionId": req.session_id,
    });
    let (kind, bound_session_id) = resolve_mcp_identity(&caller, &synthetic_params);
    let caps = CapabilitySet::for_session_kind(kind);
    let Some(spec) = berry_mcp::lookup_tool(&tool_name) else {
        return Err(ApiError::bad_request(
            "unknown_tool",
            format!("unknown tool: {tool_name}"),
        ));
    };
    if !caps.contains(spec.capability) {
        return Err(ApiError::forbidden(
            "permission_denied",
            format!("tool {tool_name} is outside caller capability set"),
        ));
    }
    if is_peer_tool(&tool_name) && peer_tools_disabled(&state, kind).await {
        return Err(ApiError::forbidden(
            "permission_denied",
            "peer tools are disabled by Hub policy (disablePeerTools)",
        ));
    }
    if matches!(spec.site, ExecutionSite::Local) {
        return Err(ApiError::bad_request(
            "runner_local_tool",
            format!("tool {tool_name} executes on local/* via ToolTransport, not Hub HTTP"),
        ));
    }
    let approval = spec.approval_for(kind);
    if approval == ApprovalPolicy::Deny {
        return Err(ApiError::forbidden(
            "permission_denied",
            format!("tool {tool_name} is denied for session kind {kind:?}"),
        ));
    }
    if matches!(
        approval,
        ApprovalPolicy::HubEnforcedPrompt | ApprovalPolicy::Prompt
    ) {
        let canonical_args = serde_json::to_string(&args).unwrap_or_default();
        let args_sha256 = crate::auth::sha256_hex(&canonical_args);
        let approved = bound_session_id.as_deref().is_some_and(|sid| {
            state.consume_mcp_approval_bound(sid, &tool_name, Some(&args_sha256))
        });
        if !approved {
            let approval_id = format!("appr_{}", &crate::auth::generate_token()[..16]);
            return Ok((
                StatusCode::ACCEPTED,
                Json(json!({
                    "status": "pending_approval",
                    "approvalId": approval_id,
                    "tool": tool_name,
                    "sessionId": bound_session_id,
                    "argsSha256": args_sha256,
                    "idempotencyKey": req.idempotency_key,
                    "hint": "Human approval required; grant via POST /api/v1/mcp/approvals and retry.",
                })),
            ));
        }
    }

    // Re-grant one-shot approval consumed above if needed? No — delegate directly
    // through the canonical RPC handler only when Auto or already approved by
    // temporarily re-minting a 5s internal grant for the identical (sid, tool)
    // so we keep ONE execution implementation with zero drift.
    if matches!(
        approval,
        ApprovalPolicy::HubEnforcedPrompt | ApprovalPolicy::Prompt
    ) && let Some(sid) = bound_session_id.as_deref()
    {
        state.grant_mcp_approval(sid, &tool_name, 5_000);
    }
    let rpc_req = McpRpcRequest {
        id: Some(json!("cli-1")),
        method: "tools/call".to_string(),
        params: synthetic_params,
    };
    let Json(rpc_out) = handle_mcp_rpc(State(state), headers, Ok(Json(rpc_req))).await?;
    if let Some(err) = rpc_out.get("error") {
        let code = err
            .get("data")
            .and_then(|d| d.get("errorCode"))
            .and_then(Value::as_str)
            .unwrap_or("tool_error");
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("tool call failed");
        let status = match code {
            "permission_denied" => StatusCode::FORBIDDEN,
            "session_not_found" | "peer_not_found" => StatusCode::NOT_FOUND,
            _ => StatusCode::BAD_REQUEST,
        };
        return Err(ApiError::new(status, code, msg));
    }
    Ok((
        StatusCode::OK,
        Json(json!({
            "status": "ok",
            "tool": tool_name,
            "result": rpc_out.get("result").cloned().unwrap_or(Value::Null),
        })),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantApprovalRequest {
    session_id: String,
    tool_name: String,
    #[serde(default)]
    ttl_ms: Option<i64>,
    #[serde(default)]
    args_sha256: Option<String>,
}

/// `POST /api/v1/mcp/approvals` — human-only endpoint (refuses `session-tools`
/// and `bot-tools` tokens) that records a short-lived one-shot server-side
/// approval grant for `(sessionId, toolName)`.
async fn grant_mcp_approval(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<GrantApprovalRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    let req = parse_json(body)?;
    let sid = req.session_id.trim();
    let tool = req.tool_name.trim();
    if sid.is_empty() || tool.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "sessionId and toolName are required",
        ));
    }
    if berry_mcp::lookup_tool(tool).is_none() {
        return Err(ApiError::bad_request(
            "unknown_tool",
            format!("unknown MCP tool: {tool}"),
        ));
    }
    // Verify the human caller owns/can access the target session.
    let _ = fetch_session_for_caller(&state, &caller, sid).await?;
    let ttl_ms = req.ttl_ms.unwrap_or(DEFAULT_APPROVAL_TTL_MS);
    state.grant_mcp_approval_bound(sid, tool, ttl_ms, req.args_sha256.clone());
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "granted": true,
            "sessionId": sid,
            "toolName": tool,
            "argsSha256": req.args_sha256,
        })),
    ))
}

/// `GET /api/v1/mcp/catalog` — returns the single authoritative `berry-mcp`
/// `tool -> route -> capability` enforcement matrix (human callers only).
async fn get_mcp_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    let tools: Vec<Value> = berry_mcp::catalog()
        .iter()
        .map(|spec| {
            json!({
                "name": spec.name,
                "description": spec.description,
                "site": spec.site,
                "capability": spec.capability,
                "scopedRoute": spec.scoped_route,
                "annotations": spec.annotations,
                "approval": {
                    "ordinary": spec.ordinary_approval,
                    "botHome": spec.bot_home_approval,
                    "worker": spec.worker_approval,
                },
                "inputSchema": spec.input_schema(),
            })
        })
        .collect();
    Ok(Json(json!({
        "tools": tools,
        "unexposedRoutes": berry_mcp::INTENTIONALLY_UNEXPOSED_ROUTES,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpRpcRequest {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn rpc_ok(id: Option<Value>, result: Value) -> Json<Value> {
    Json(json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "result": result,
    }))
}

fn rpc_err(id: Option<Value>, code: i64, error_code: &str, message: &str) -> Json<Value> {
    Json(json!({
        "jsonrpc": "2.0",
        "id": id.unwrap_or(Value::Null),
        "error": {
            "code": code,
            "message": message,
            "data": { "errorCode": error_code },
        }
    }))
}

/// Derive `(SessionKind, bound_session_id)` strictly from the server-verified
/// [`Caller`] token — NEVER trusting caller-supplied headers.
fn resolve_mcp_identity(caller: &Caller, params: &Value) -> (SessionKind, Option<String>) {
    if caller.is_bot_tools() {
        return (
            SessionKind::BotHome,
            caller.session_id().map(str::to_string),
        );
    }
    if caller.is_worker_tools() {
        return (SessionKind::Worker, caller.session_id().map(str::to_string));
    }
    if caller.is_session_tools() {
        return (
            SessionKind::Ordinary,
            caller.session_id().map(str::to_string),
        );
    }
    // Authenticated human caller (Admin or regular User): session_id may be
    // passed in JSON-RPC params and is still verified via `fetch_session_for_caller`.
    let sid = params
        .get("sessionId")
        .or_else(|| params.get("arguments").and_then(|a| a.get("sessionId")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    (SessionKind::Ordinary, sid)
}

/// `POST /api/v1/mcp` — fail-closed Hub MCP JSON-RPC 2.0 gateway (P0 S-01 / A-01).
async fn handle_mcp_rpc(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<McpRpcRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = resolve_caller(&state, bearer_from_headers(&headers).as_deref()).await?;
    let req = parse_json(body)?;
    let (kind, bound_session_id) = resolve_mcp_identity(&caller, &req.params);
    let caps = CapabilitySet::for_session_kind(kind);

    match req.method.as_str() {
        "initialize" => {
            let negotiated = req
                .params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| matches!(*v, "2024-11-05" | "2025-03-26" | "2025-06-18"))
                .unwrap_or("2024-11-05");
            Ok(rpc_ok(
                req.id,
                json!({
                    "protocolVersion": negotiated,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "berry-hub-mcp", "version": env!("CARGO_PKG_VERSION") },
                }),
            ))
        }
        "tools/list" => {
            let tools: Vec<Value> = berry_mcp::tools_for_session(kind, &caps)
                .into_iter()
                .filter(|spec| spec.site == ExecutionSite::Hub)
                .map(|spec| spec.to_mcp_wire())
                .collect();
            Ok(rpc_ok(req.id, json!({ "tools": tools })))
        }
        "tools/call" => {
            let name = req
                .params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let args = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let Some(spec) = berry_mcp::lookup_tool(name) else {
                return Ok(rpc_err(
                    req.id,
                    -32601,
                    "unknown_tool",
                    &format!("unknown MCP tool: {name}"),
                ));
            };
            if spec.site != ExecutionSite::Hub {
                return Ok(rpc_err(
                    req.id,
                    -32602,
                    "local_tool_only",
                    &format!("tool {name} executes locally on the runner"),
                ));
            }
            if !caps.contains(spec.capability) {
                return Ok(rpc_err(
                    req.id,
                    -32003,
                    "permission_denied",
                    &format!("session lacks capability {:?}", spec.capability),
                ));
            }
            let approval = spec.approval_for(kind);
            if approval == ApprovalPolicy::Deny {
                return Ok(rpc_err(
                    req.id,
                    -32003,
                    "permission_denied",
                    &format!("tool {name} is denied for session kind {kind:?}"),
                ));
            }
            if matches!(
                approval,
                ApprovalPolicy::HubEnforcedPrompt | ApprovalPolicy::Prompt
            ) {
                let approved = bound_session_id
                    .as_deref()
                    .is_some_and(|sid| state.consume_mcp_approval(sid, name));
                if !approved {
                    return Ok(rpc_err(
                        req.id,
                        -32004,
                        "approval_required",
                        &format!("tool {name} requires server-side approval before execution"),
                    ));
                }
            }

            let session_id = bound_session_id.as_deref();

            match name {
                "change_title" => {
                    let Some(sid) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "bound session identity is required for change_title",
                        ));
                    };
                    let title: String = args
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .chars()
                        .take(200)
                        .collect();
                    if title.is_empty() {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "invalid_title",
                            "title must not be empty",
                        ));
                    }
                    let session = match fetch_session_for_caller(&state, &caller, sid).await {
                        Ok(s) => s,
                        Err(_) => {
                            return Ok(rpc_err(
                                req.id,
                                -32004,
                                "session_not_found",
                                "session not found or outside caller scope",
                            ));
                        }
                    };
                    if session.title_locked {
                        return Ok(rpc_ok(
                            req.id,
                            json!({
                                "content": [{ "type": "text", "text": "Title is locked by user; kept existing title." }],
                                "structuredContent": { "locked": true, "title": session.title },
                            }),
                        ));
                    }
                    state
                        .store
                        .set_session_title(sid, &title)
                        .await
                        .map_err(ApiError::from_store)?;
                    let _ = crate::session_events::emit_title_changed(
                        &state,
                        sid,
                        &title,
                        session.title.as_deref(),
                        "agent",
                    )
                    .await;
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": format!("Title set to: {title}") }],
                            "structuredContent": { "locked": false, "title": title },
                        }),
                    ))
                }
                "list_peers" => {
                    let limit = args
                        .get("limit")
                        .and_then(Value::as_i64)
                        .unwrap_or(30)
                        .clamp(1, 100);
                    let rows = state
                        .store
                        .list_sessions(caller.namespace(), limit + 1)
                        .await
                        .map_err(ApiError::from_store)?;
                    let peers: Vec<Value> = rows
                        .into_iter()
                        .filter(|s| session_id != Some(s.id.as_str()))
                        .take(limit as usize)
                        .map(|s| {
                            json!({
                                "id": s.id,
                                "title": s.title,
                                "agent": s.agent,
                                "status": s.status,
                                "updatedAt": s.updated_at,
                            })
                        })
                        .collect();
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&peers).unwrap_or_default() }],
                            "structuredContent": { "peers": peers },
                        }),
                    ))
                }
                "inspect_peer" => {
                    let prefix = args
                        .get("sessionIdPrefix")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    if prefix.is_empty() {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "invalid_prefix",
                            "sessionIdPrefix is required",
                        ));
                    }
                    let rows = state
                        .store
                        .list_sessions(caller.namespace(), 100)
                        .await
                        .map_err(ApiError::from_store)?;
                    let Some(peer) = rows
                        .into_iter()
                        .find(|s| session_id != Some(s.id.as_str()) && s.id.starts_with(prefix))
                    else {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "peer_not_found",
                            "peer session not found",
                        ));
                    };
                    let summary = json!({
                        "id": peer.id,
                        "title": peer.title,
                        "agent": peer.agent,
                        "status": peer.status,
                        "cwd": peer.cwd,
                        "updatedAt": peer.updated_at,
                    });
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&summary).unwrap_or_default() }],
                            "structuredContent": { "peer": summary },
                        }),
                    ))
                }
                "goal" => {
                    let Some(sid) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "bound session identity is required for goal",
                        ));
                    };
                    if fetch_session_for_caller(&state, &caller, sid)
                        .await
                        .is_err()
                    {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "session_not_found",
                            "session not found or outside caller scope",
                        ));
                    }
                    let proj = state
                        .store
                        .get_session_state(sid)
                        .await
                        .map_err(ApiError::from_store)?
                        .unwrap_or_default();
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&proj.goal).unwrap_or_default() }],
                            "structuredContent": { "goal": proj.goal },
                        }),
                    ))
                }
                "notify" => {
                    let raw_message = args
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    if raw_message.is_empty() {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "invalid_message",
                            "message must not be empty",
                        ));
                    }
                    let raw_title = args
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                        .unwrap_or("Berry Notification");
                    let title = berry_protocol::bots::redact_secrets(raw_title);
                    let message = berry_protocol::bots::redact_secrets(raw_message);
                    if state.config.notice_planner {
                        if let Err(err) = crate::notice_planner::enqueue_agent_notify(
                            &state, session_id, &title, &message,
                        )
                        .await
                        {
                            return Ok(rpc_err(req.id, -32000, "outbox_failed", &err.message));
                        }
                    } else if let Some(notifier) = &state.notifier {
                        // D1 / owner-5: agent notifications never consume emergency ServerChan quota.
                        notifier.notify_text_detached(
                            crate::notify::Sinks::NoServerChan,
                            "mcp.notify",
                            &title,
                            &message,
                        );
                    }
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": "Notification queued." }],
                            "structuredContent": { "queued": true, "title": title },
                        }),
                    ))
                }
                "list_machines" => {
                    let machines = state
                        .store
                        .list_machines(caller.namespace())
                        .await
                        .map_err(ApiError::from_store)?;
                    let list: Vec<Value> = machines
                        .into_iter()
                        .map(|m| {
                            json!({
                                "id": m.id,
                                "name": m.name,
                                "onlineState": m.online_state,
                            })
                        })
                        .collect();
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&list).unwrap_or_default() }],
                            "structuredContent": { "machines": list },
                        }),
                    ))
                }
                "session_job" => {
                    let Some(sid) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "bound session identity is required for session_job",
                        ));
                    };
                    if fetch_session_for_caller(&state, &caller, sid)
                        .await
                        .is_err()
                    {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "session_not_found",
                            "session not found or outside caller scope",
                        ));
                    }
                    let tasks: Vec<Value> = state
                        .store
                        .list_session_tasks(sid)
                        .await
                        .map_err(ApiError::from_store)?
                        .into_iter()
                        .map(|t| {
                            json!({
                                "id": t.id,
                                "kind": t.kind,
                                "state": t.state,
                                "runCount": t.run_count,
                            })
                        })
                        .collect();
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&tasks).unwrap_or_default() }],
                            "structuredContent": { "tasks": tasks },
                        }),
                    ))
                }
                "ping_peer" => {
                    let prefix = args
                        .get("sessionIdPrefix")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    let message = args
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    if prefix.is_empty() || message.is_empty() {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "invalid_request",
                            "sessionIdPrefix and message are required",
                        ));
                    }
                    let rows = state
                        .store
                        .list_sessions(caller.namespace(), 100)
                        .await
                        .map_err(ApiError::from_store)?;
                    let Some(peer) = rows
                        .into_iter()
                        .find(|s| session_id != Some(s.id.as_str()) && s.id.starts_with(prefix))
                    else {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "peer_not_found",
                            "peer session not found",
                        ));
                    };
                    let dispatched = crate::http::dispatch_prompt_in(
                        &state,
                        &caller,
                        &peer.id,
                        message,
                        None,
                        None,
                        &[],
                        false,
                    )
                    .await?;
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": format!("Delivered message to peer {}", peer.id) }],
                            "structuredContent": {
                                "peerSessionId": peer.id,
                                "commandId": dispatched.command_id,
                                "state": dispatched.state,
                            },
                        }),
                    ))
                }
                "spawn_peer" => {
                    let Some(own_id) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "bound session identity is required for spawn_peer",
                        ));
                    };
                    let message = args
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    if message.is_empty() {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "invalid_message",
                            "message must not be empty",
                        ));
                    }
                    if !state.try_record_peer_spawn(own_id) {
                        return Ok(rpc_err(
                            req.id,
                            -32005,
                            "spawn_quota_exceeded",
                            "session exceeded maximum peer spawns per hour",
                        ));
                    }
                    let own = match fetch_session_for_caller(&state, &caller, own_id).await {
                        Ok(s) => s,
                        Err(_) => {
                            return Ok(rpc_err(
                                req.id,
                                -32004,
                                "session_not_found",
                                "parent session not found or outside caller scope",
                            ));
                        }
                    };
                    let created = state
                        .store
                        .create_session(berry_store::NewSession {
                            id: None,
                            namespace: Some(own.namespace),
                            machine_id: args
                                .get("machine")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .or(own.machine_id),
                            tag: None,
                            agent: args
                                .get("agent")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .or(own.agent),
                            model: args
                                .get("model")
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            cwd: args
                                .get("cwd")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .or(own.cwd),
                            metadata: None,
                        })
                        .await
                        .map_err(ApiError::from_store)?;
                    if let Some(name) = args
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let _ = state.store.set_session_title(&created.id, name).await;
                    }
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": format!("Spawned peer session {}", created.id) }],
                            "structuredContent": { "sessionId": created.id },
                        }),
                    ))
                }
                "session_task" => {
                    let Some(sid) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "bound session identity is required for session_task",
                        ));
                    };
                    if fetch_session_for_caller(&state, &caller, sid)
                        .await
                        .is_err()
                    {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "session_not_found",
                            "session not found or outside caller scope",
                        ));
                    }
                    let tasks: Vec<Value> = state
                        .store
                        .list_session_tasks(sid)
                        .await
                        .map_err(ApiError::from_store)?
                        .into_iter()
                        .map(|t| {
                            json!({
                                "id": t.id,
                                "kind": t.kind,
                                "state": t.state,
                                "runCount": t.run_count,
                            })
                        })
                        .collect();
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&tasks).unwrap_or_default() }],
                            "structuredContent": { "tasks": tasks },
                        }),
                    ))
                }
                "bot_item" => {
                    let Some(sid) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "bound BotHome session is required for bot_item",
                        ));
                    };
                    let Some(bot) = state
                        .store
                        .get_bot_by_home_chat(sid)
                        .await
                        .map_err(ApiError::from_store)?
                    else {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "bot_not_found",
                            "calling session is not bound to a bot home chat",
                        ));
                    };
                    let items: Vec<Value> = state
                        .store
                        .list_bot_items(&bot.id)
                        .await
                        .map_err(ApiError::from_store)?
                        .into_iter()
                        .map(|item| {
                            json!({
                                "id": item.id,
                                "number": item.number,
                                "title": item.title,
                                "status": item.status,
                                "updatedAt": item.updated_at,
                            })
                        })
                        .collect();
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&items).unwrap_or_default() }],
                            "structuredContent": { "botId": bot.id, "items": items },
                        }),
                    ))
                }
                "answer_peer" => {
                    let prefix = args
                        .get("sessionIdPrefix")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    let request_id = args
                        .get("requestId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    let decision = args
                        .get("decision")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    if prefix.is_empty() || request_id.is_empty() || decision.is_empty() {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "invalid_request",
                            "sessionIdPrefix, requestId, and decision are required",
                        ));
                    }
                    let rows = state
                        .store
                        .list_sessions(caller.namespace(), 100)
                        .await
                        .map_err(ApiError::from_store)?;
                    let Some(peer) = rows
                        .into_iter()
                        .find(|s| session_id != Some(s.id.as_str()) && s.id.starts_with(prefix))
                    else {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "peer_not_found",
                            "peer session not found",
                        ));
                    };
                    let (_, handle) = match crate::http::runner_for_session(&state, &peer).await {
                        Ok(found) => found,
                        Err(err) => {
                            return Ok(rpc_err(req.id, -32004, &err.code, &err.message));
                        }
                    };
                    let command_id = state.gen_id("cmd");
                    let params = berry_protocol::RespondPermissionParams {
                        command_id: command_id.clone(),
                        session_id: peer.id.clone(),
                        request_id: request_id.to_string(),
                        option_id: Some(decision.to_string()),
                        payload: args
                            .get("reason")
                            .and_then(Value::as_str)
                            .map(|r| json!({ "reason": r })),
                    };
                    let val = serde_json::to_value(&params)
                        .map_err(|_| ApiError::internal("failed to serialize permission answer"))?;
                    let frame = crate::ws_util::notification(
                        berry_protocol::methods::HUB_COMMAND_RESPOND_PERMISSION,
                        val,
                    );
                    crate::http::send_command_frame(&handle.tx, &frame).await?;
                    crate::http::record_command(
                        &state,
                        &command_id,
                        &peer.id,
                        "respond_permission",
                    )
                    .await;
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": format!("Sent decision '{decision}' to peer {}", peer.id) }],
                            "structuredContent": { "peerSessionId": peer.id, "requestId": request_id, "decision": decision },
                        }),
                    ))
                }
                "machine_local_read" => {
                    let Some(sid) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "bound session identity is required for machine_local_read",
                        ));
                    };
                    let session = match fetch_session_for_caller(&state, &caller, sid).await {
                        Ok(s) => s,
                        Err(_) => {
                            return Ok(rpc_err(
                                req.id,
                                -32004,
                                "session_not_found",
                                "session not found or outside caller scope",
                            ));
                        }
                    };
                    let Some(mid) = session.machine_id.as_deref() else {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "machine_unbound",
                            "session has no bound machine",
                        ));
                    };
                    let Some(machine) = state
                        .store
                        .get_machine(mid)
                        .await
                        .map_err(ApiError::from_store)?
                        .filter(|m| caller.can_access_machine(m))
                    else {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "machine_not_found",
                            "machine not found or outside caller scope",
                        ));
                    };
                    let info = json!({
                        "machineId": machine.id,
                        "name": machine.name,
                        "onlineState": machine.online_state,
                        "runnerVersion": machine.runner_version,
                    });
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": serde_json::to_string(&info).unwrap_or_default() }],
                            "structuredContent": info,
                        }),
                    ))
                }
                "session_search" => {
                    let query = args
                        .get("query")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    let limit = args
                        .get("limit")
                        .and_then(Value::as_i64)
                        .unwrap_or(20)
                        .clamp(1, 50);
                    let hits = state
                        .store
                        .search_messages(query, None, caller.namespace(), limit)
                        .await
                        .map_err(ApiError::from_store)?;
                    let dtos: Vec<_> = hits.iter().map(|h| h.to_dto()).collect();
                    let summary = if dtos.is_empty() {
                        "No matching messages found.".to_string()
                    } else {
                        dtos.iter()
                            .map(|h| format!("[{} #{}] {}", h.session_id, h.seq, h.snippet))
                            .collect::<Vec<_>>()
                            .join("\n")
                    };
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": summary }],
                            "structuredContent": { "count": dtos.len(), "hits": dtos },
                        }),
                    ))
                }
                _ => Ok(rpc_err(
                    req.id,
                    -32601,
                    "tool_route_delegated",
                    &format!("tool {name} is handled via its scoped session route"),
                )),
            }
        }
        other => Ok(rpc_err(
            req.id,
            -32601,
            "method_not_found",
            &format!("unsupported MCP method: {other}"),
        )),
    }
}
