//! Hub HTTP & JSON-RPC 2.0 surface for the unified `berry-mcp` registry,
//! scoped MCP capability gateway (Wave 4 / Constitution G6), and L-01
//! `logout-all` token revocation.

use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::HeaderMap;
use axum::{Json, Router};
use berry_mcp::{ApprovalPolicy, CapabilitySet, ExecutionSite, SessionKind};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::ApiError;
use crate::http::{parse_json, require_client};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/mcp/catalog", axum::routing::get(get_mcp_catalog))
        .route("/api/v1/mcp", axum::routing::post(handle_mcp_rpc))
}

/// `GET /api/v1/mcp/catalog` — returns the single authoritative `berry-mcp`
/// `tool -> route -> capability` enforcement matrix.
async fn get_mcp_catalog(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiError> {
    let _caller = require_client(&state, &headers).await?;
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

fn parse_session_kind(headers: &HeaderMap) -> SessionKind {
    match headers
        .get("x-berry-session-kind")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        Some("bot_home") => SessionKind::BotHome,
        Some("worker") => SessionKind::Worker,
        _ => SessionKind::Ordinary,
    }
}

/// `POST /api/v1/mcp` — unified Hub MCP JSON-RPC 2.0 gateway (Wave 4).
///
/// Enforces `berry-mcp`'s single `tool -> route -> capability` contract and
/// `ApprovalPolicy` fail-closed across every flavor.
async fn handle_mcp_rpc(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<McpRpcRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let kind = parse_session_kind(&headers);
    let caps = CapabilitySet::for_session_kind(kind);

    match req.method.as_str() {
        "initialize" => Ok(rpc_ok(
            req.id,
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "berry-hub-mcp", "version": env!("CARGO_PKG_VERSION") },
            }),
        )),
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
            let approved_header = headers
                .get("x-berry-approval-granted")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.trim() == "1" || v.trim() == "true");
            if matches!(
                approval,
                ApprovalPolicy::HubEnforcedPrompt | ApprovalPolicy::Prompt
            ) && !approved_header
            {
                return Ok(rpc_err(
                    req.id,
                    -32004,
                    "approval_required",
                    &format!("tool {name} requires explicit approval before execution"),
                ));
            }

            let session_id = headers
                .get("x-berry-session-id")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty());

            match name {
                "change_title" => {
                    let Some(sid) = session_id else {
                        return Ok(rpc_err(
                            req.id,
                            -32602,
                            "missing_session",
                            "x-berry-session-id header is required for change_title",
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
                    let Some(session) = state
                        .store
                        .get_session(sid)
                        .await
                        .map_err(ApiError::from_store)?
                    else {
                        return Ok(rpc_err(
                            req.id,
                            -32004,
                            "session_not_found",
                            "session not found",
                        ));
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
                    let Some(peer) = rows.into_iter().find(|s| s.id.starts_with(prefix)) else {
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
                            "x-berry-session-id header is required for goal",
                        ));
                    };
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
                    let title = args
                        .get("title")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                        .unwrap_or("Berry Notification");
                    if let Some(notifier) = &state.notifier {
                        notifier.notify_text_detached(
                            crate::notify::Sinks::All,
                            "mcp.notify",
                            title,
                            message,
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
                            "x-berry-session-id header is required for session_job",
                        ));
                    };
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
                    Ok(rpc_ok(
                        req.id,
                        json!({
                            "content": [{ "type": "text", "text": format!("Found {} matching messages.", hits.len()) }],
                            "structuredContent": { "count": hits.len() },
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
