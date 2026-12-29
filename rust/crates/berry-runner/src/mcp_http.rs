//! The bridge's tools over MCP **streamable HTTP**, for agents whose
//! integration registers an HTTP MCP server rather than a stdio one. Pi's RPC
//! mode takes no stdio bridge; its extension registers this URL
//! (`BERRY_PI_MCP_URL`) and calls it with the MCP streamable HTTP transport.
//!
//! Same tools and same credential gating as [`crate::mcp_bridge`] — the
//! JSON-RPC dispatch is shared ([`mcp_bridge::handle`]); this module adds only
//! the transport:
//! - `POST` carries the calls. `initialize` mints a session id the client
//!   carries in `mcp-session-id` on every later request; an absent or unknown
//!   id is `404` so the client re-initializes (the Pi extension does exactly
//!   this). Notifications (no `id`) are acknowledged with `202`.
//! - `GET` is the server→client SSE stream. The bridge sends no unsolicited
//!   notifications, so it stays open with keep-alive only.
//! - `DELETE` ends a session.
//!
//! Binds loopback only: the tools are this machine's own (skill lookup, image
//! display) or call the hub with the session's token; nothing is exposed off
//! the machine.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use futures_util::stream;
use serde_json::{Value, json};
use tokio::sync::Mutex;

use crate::mcp_bridge::{self, Launch};

struct HttpState {
    launch: Launch,
    sessions: Mutex<HashMap<String, ()>>,
    /// A per-turn bearer the caller must present (Authorization header or
    /// `?token=`). `None` only for a stand-in/test server; the Pi bridge always
    /// mints one so a stray local process cannot drive the turn's tools.
    token: Option<String>,
}

/// Bind on `addr` (`127.0.0.1:0` for an ephemeral port) and serve in the
/// background. Returns the bound address — the URL to hand the agent — and the
/// task handle; abort it when the turn is over.
pub(crate) async fn serve(
    launch: Launch,
    addr: SocketAddr,
    token: Option<String>,
) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<()>)> {
    let state = Arc::new(HttpState {
        launch,
        sessions: Mutex::new(HashMap::new()),
        token,
    });
    let app = Router::new()
        .route("/mcp", post(post_mcp).get(get_mcp).delete(delete_mcp))
        .route("/", post(post_mcp).get(get_mcp).delete(delete_mcp))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let bound = listener.local_addr()?;
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    Ok((bound, handle))
}

/// Whether the caller presents the per-turn bearer (header or `?token=`).
/// A server with no token configured admits everyone (stand-in/test only).
fn authed(state: &HttpState, headers: &HeaderMap, query: Option<&str>) -> bool {
    let Some(token) = state.token.as_deref() else {
        return true;
    };
    if let Some(value) = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        && value.strip_prefix("Bearer ").map(str::trim) == Some(token)
    {
        return true;
    }
    if let Some(query) = query {
        for pair in query.split('&') {
            if pair.strip_prefix("token=") == Some(token) {
                return true;
            }
        }
    }
    false
}

fn session_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

fn json_response(status: StatusCode, body: Value) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

async fn post_mcp(
    State(state): State<Arc<HttpState>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    if !authed(&state, &headers, query.as_deref()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            rpc_error(&Value::Null, -32700, "parse error"),
        );
    };
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let is_notification = message.get("id").is_none();

    if method == "initialize" {
        let sid = crate::util::fresh_uuid();
        state.sessions.lock().await.insert(sid.clone(), ());
        let reply = mcp_bridge::handle(&message, &state.launch)
            .await
            .unwrap_or_else(|| json!({"jsonrpc": "2.0", "id": id, "result": {}}));
        let mut resp = json_response(StatusCode::OK, reply);
        if let Ok(value) = sid.parse() {
            resp.headers_mut().insert("mcp-session-id", value);
        }
        return resp;
    }

    // A notification (`notifications/initialized`, ...) is acknowledged without
    // a body; the dispatch still sees it.
    if is_notification {
        let _ = mcp_bridge::handle(&message, &state.launch).await;
        return StatusCode::ACCEPTED.into_response();
    }

    // Every other request carries the session `initialize` minted. An absent
    // id is a bad request; an unknown one is 404 so the client re-initializes.
    let Some(sid) = session_id(&headers) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            rpc_error(&id, -32600, "missing mcp-session-id"),
        );
    };
    if !state.sessions.lock().await.contains_key(&sid) {
        return json_response(
            StatusCode::NOT_FOUND,
            rpc_error(&id, -32600, "unknown session; re-initialize"),
        );
    }
    match mcp_bridge::handle(&message, &state.launch).await {
        Some(reply) => json_response(StatusCode::OK, reply),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

async fn get_mcp(
    State(state): State<Arc<HttpState>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    if !authed(&state, &headers, query.as_deref()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(sid) = session_id(&headers) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if !state.sessions.lock().await.contains_key(&sid) {
        return StatusCode::NOT_FOUND.into_response();
    }
    // No unsolicited notifications: an open keep-alive stream satisfies the
    // client's server→client channel.
    let stream = stream::pending::<Result<Event, Infallible>>();
    Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response()
}

async fn delete_mcp(
    State(state): State<Arc<HttpState>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    if !authed(&state, &headers, query.as_deref()) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if let Some(sid) = session_id(&headers) {
        state.sessions.lock().await.remove(&sid);
    }
    StatusCode::OK.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    async fn spawn() -> (String, tokio::task::JoinHandle<()>) {
        let launch = Launch::new(
            PathBuf::from("."),
            None,
            None,
            false,
            true,
            "claude".to_string(),
        );
        let addr: SocketAddr = "127.0.0.1:0".parse().unwrap();
        let (bound, handle) = serve(launch, addr, None).await.expect("bind");
        (format!("http://{bound}/mcp"), handle)
    }

    async fn initialize(client: &reqwest::Client, url: &str) -> String {
        let res = client
            .post(url)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"0"}}}))
            .send()
            .await
            .expect("initialize");
        assert_eq!(res.status(), 200);
        let sid = res
            .headers()
            .get("mcp-session-id")
            .expect("session id header")
            .to_str()
            .unwrap()
            .to_string();
        let body: Value = res.json().await.unwrap();
        assert_eq!(body["result"]["serverInfo"]["name"], "berry-bot");
        sid
    }

    #[tokio::test]
    async fn a_token_protected_server_refuses_a_caller_without_the_bearer() {
        let launch = Launch::new(
            PathBuf::from("."),
            None,
            None,
            false,
            true,
            "pi".to_string(),
        );
        let addr: SocketAddr = "127.0.0.1:0".parse().unwrap();
        let (bound, handle) = serve(launch, addr, Some("s3cret".to_string()))
            .await
            .expect("bind");
        let base = format!("http://{bound}/mcp");
        let client = reqwest::Client::new();
        let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"0"}}});
        // No bearer: refused.
        let bare = client.post(&base).json(&init).send().await.unwrap();
        assert_eq!(bare.status(), 401);
        // Wrong bearer: refused.
        let wrong = client
            .post(format!("{base}?token=nope"))
            .json(&init)
            .send()
            .await
            .unwrap();
        assert_eq!(wrong.status(), 401);
        // The token in the query (as the Pi URL carries it): admitted.
        let ok = client
            .post(format!("{base}?token=s3cret"))
            .json(&init)
            .send()
            .await
            .unwrap();
        assert_eq!(ok.status(), 200);
        // The Authorization header works too.
        let hdr = client
            .post(&base)
            .header("Authorization", "Bearer s3cret")
            .json(&init)
            .send()
            .await
            .unwrap();
        assert_eq!(hdr.status(), 200);
        handle.abort();
    }

    #[tokio::test]
    async fn initialize_list_and_call_roundtrip_over_http() {
        let (url, handle) = spawn().await;
        let client = reqwest::Client::new();
        let sid = initialize(&client, &url).await;

        // A call without the session id is refused; with it, tools/list works.
        let no_session = client
            .post(&url)
            .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
            .send()
            .await
            .unwrap();
        assert_eq!(no_session.status(), 400);

        let list: Value = client
            .post(&url)
            .header("mcp-session-id", &sid)
            .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let names: Vec<&str> = list["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["name"].as_str().unwrap())
            .collect();
        assert!(names.contains(&"skill_lookup"), "{names:?}");
        assert!(names.contains(&"display_image"), "{names:?}");
        // No session token: change_title is not served.
        assert!(!names.contains(&"change_title"), "{names:?}");

        // An unknown tool comes back as an MCP error result, not a transport
        // failure.
        let call: Value = client
            .post(&url)
            .header("mcp-session-id", &sid)
            .json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"skill_lookup","arguments":{"name":"no-such-skill"}}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(call["result"].is_object(), "{call}");

        // DELETE ends the session; a later call is 404 (client re-initializes).
        let del = client
            .delete(&url)
            .header("mcp-session-id", &sid)
            .send()
            .await
            .unwrap();
        assert_eq!(del.status(), 200);
        let after: reqwest::StatusCode = client
            .post(&url)
            .header("mcp-session-id", &sid)
            .json(&json!({"jsonrpc":"2.0","id":4,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(after, 404);
        handle.abort();
    }

    #[tokio::test]
    async fn an_unknown_session_is_404_so_the_client_reinitializes() {
        let (url, handle) = spawn().await;
        let client = reqwest::Client::new();
        let status = client
            .post(&url)
            .header("mcp-session-id", "not-a-session")
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(status, 404);
        handle.abort();
    }
}
