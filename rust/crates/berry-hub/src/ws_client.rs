//! Client WebSocket endpoint (`/ws/v1/client`).
//!
//! `client.hello`, `client.subscribe` (replay + live; or, with `scope:
//! "namespace"`, told of a scope's session changes — `crate::list_changes`),
//! `client.unsubscribe`, `client.ping`, and optional `client.prompt` /
//! `client.cancel`.

use std::collections::HashMap;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use berry_protocol::{
    AnyFrame, ClientSubscribeParams, ClientSubscribeScopeParams, EventBatchKind,
    HubEventNotification, HubSnapshotRequired, methods,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::auth::{Caller, bearer_from_headers, resolve_caller};
use crate::list_changes::{self, ListScope, ListWatcher};
use crate::state::{
    AppState, CONNECTION_BUFFER, SUBSCRIBER_BUFFER, Subscriber, remove_subscription,
};
use crate::ws_util::{notification, rpc_error, rpc_result, send_value, with_ws_limits};

/// Maximum events fetched per replay page.
const REPLAY_PAGE_LIMIT: i64 = 500;
/// Hard cap on replay pages before forcing a snapshot.
const REPLAY_MAX_PAGES: usize = 10;
/// Maximum number of distinct session subscriptions one client WS connection
/// may hold at once (M-12).
const MAX_SUBSCRIPTIONS_PER_CONNECTION: usize = 64;
/// Maximum number of scopes one client WS connection may be told of at once.
const MAX_SCOPE_SUBSCRIPTIONS_PER_CONNECTION: usize = 4;

pub async fn client_ws_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    ws: WebSocketUpgrade,
) -> Response {
    let token = bearer_from_headers(&headers).or_else(|| {
        query
            .get("token")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    let caller = match resolve_caller(&state, token.as_deref()).await {
        Ok(caller) => caller,
        Err(err) => return err.into_response(),
    };
    with_ws_limits(ws).on_upgrade(move |socket| handle_client_socket(state, caller, socket))
}

async fn handle_client_socket(state: AppState, caller: Caller, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(CONNECTION_BUFFER);
    let writer = tokio::spawn(async move {
        while let Some(text) = out_rx.recv().await {
            if sink.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    // Subscription ids owned by this connection: (session_id, sub_id).
    let mut subs: Vec<(String, u64)> = Vec::new();

    loop {
        let Some(incoming) = stream.next().await else {
            break;
        };
        let msg = match incoming {
            Ok(m) => m,
            Err(_) => break,
        };
        match msg {
            Message::Text(text) => {
                let keep = handle_frame(&state, &caller, &out_tx, &mut subs, text.as_str()).await;
                if !keep {
                    break;
                }
            }
            Message::Binary(_) => {}
            Message::Close(_) => break,
            Message::Ping(_) | Message::Pong(_) => {}
        }
    }

    for (key, sub_id) in subs.drain(..) {
        match list_changes::scope_of_key(&key) {
            Some(scope) => list_changes::remove_watcher(&state, &scope, sub_id).await,
            None => {
                let _ = remove_subscription(&state, &key, sub_id).await;
            }
        }
    }
    drop(out_tx);
    writer.abort();
}

async fn handle_frame(
    state: &AppState,
    caller: &Caller,
    out_tx: &mpsc::Sender<String>,
    subs: &mut Vec<(String, u64)>,
    text: &str,
) -> bool {
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(err) => {
            let n = notification(
                methods::HUB_ERROR,
                json!({"code": "invalid_frame", "message": err.to_string()}),
            );
            return send_value(out_tx, &n).await;
        }
    };
    let Some(method) = frame.method.clone() else {
        return true;
    };
    let id = frame.id.clone();
    let params = frame.params.clone().unwrap_or(Value::Null);

    match method.as_str() {
        methods::CLIENT_HELLO => handle_hello(state, out_tx, id).await,
        methods::CLIENT_SUBSCRIBE => {
            if is_scope_subscribe(&params) {
                return handle_scope_subscribe(state, caller, out_tx, subs, id, params).await;
            }
            handle_subscribe(state, caller, out_tx, subs, id, params).await
        }
        methods::CLIENT_UNSUBSCRIBE => {
            handle_unsubscribe(state, caller, out_tx, subs, id, params).await
        }
        methods::CLIENT_PING => {
            let n = notification(methods::HUB_PONG, json!({}));
            if !send_value(out_tx, &n).await {
                return false;
            }
            match id {
                Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
                None => true,
            }
        }
        "client.prompt" => handle_client_prompt(state, caller, out_tx, id, params).await,
        "client.cancel" => handle_client_cancel(state, caller, out_tx, id, params).await,
        other => {
            tracing::debug!(method = %other, "unknown client method");
            match id {
                Some(id) => {
                    send_value(
                        out_tx,
                        &rpc_error(&id, "method_not_found", &format!("unknown method {other}")),
                    )
                    .await
                }
                None => true,
            }
        }
    }
}

async fn handle_hello(state: &AppState, out_tx: &mpsc::Sender<String>, id: Option<String>) -> bool {
    let welcome = serde_json::to_value(berry_protocol::HubWelcome {
        hub_version: state.config.hub_version.clone(),
        protocol_version: berry_protocol::PROTOCOL_VERSION,
        api_version: berry_protocol::API_VERSION,
        limits: None,
        capabilities: None,
    })
    .unwrap_or_else(|_| json!({}));
    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, welcome)).await,
        None => {
            let n = notification(methods::HUB_WELCOME, welcome);
            send_value(out_tx, &n).await
        }
    }
}

async fn handle_subscribe(
    state: &AppState,
    caller: &Caller,
    out_tx: &mpsc::Sender<String>,
    subs: &mut Vec<(String, u64)>,
    id: Option<String>,
    params: Value,
) -> bool {
    let params: ClientSubscribeParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };
    let session_id = params.session_id.clone();
    // M-12: cap distinct subscriptions per connection before doing any replay
    // work. Re-subscribing to an already subscribed session replaces the old
    // subscription and does not count against the cap.
    let already_subscribed = subs.iter().any(|(sid, _)| sid == &session_id);
    if !already_subscribed && subs.len() >= MAX_SUBSCRIPTIONS_PER_CONNECTION {
        let n = notification(
            methods::HUB_ERROR,
            json!({
                "code": "too_many_subscriptions",
                "message": format!(
                    "a connection may subscribe to at most {MAX_SUBSCRIPTIONS_PER_CONNECTION} sessions"
                ),
                "sessionId": session_id,
            }),
        );
        return send_value(out_tx, &n).await;
    }

    match state.store.get_session(&session_id).await {
        // A session in another namespace is indistinguishable from a missing
        // one: hub.error session_not_found and no subscription/replay.
        Ok(Some(session)) if caller.can_access_session(&session) => {}
        Ok(_) => {
            let n = notification(
                methods::HUB_ERROR,
                json!({
                    "code": "session_not_found",
                    "message": format!("session {session_id} not found"),
                    "sessionId": session_id,
                }),
            );
            return send_value(out_tx, &n).await;
        }
        Err(err) => {
            tracing::warn!(error = %err, session_id = %session_id, "failed to look up session");
            let n = notification(
                methods::HUB_ERROR,
                json!({"code": "store_error", "message": err.to_string()}),
            );
            return send_value(out_tx, &n).await;
        }
    }

    // Replay from `after` (exclusive) page by page until caught up.
    let mut cursor = params.after;
    let mut pages = 0usize;
    let mut snapshot_reason: Option<String> = None;
    loop {
        let page = match state
            .store
            .list_events(&session_id, cursor, REPLAY_PAGE_LIMIT)
            .await
        {
            Ok(page) => page,
            Err(err) => {
                tracing::warn!(error = %err, session_id = %session_id, "failed to list events for replay");
                let n = notification(
                    methods::HUB_ERROR,
                    json!({"code": "store_error", "message": err.to_string()}),
                );
                return send_value(out_tx, &n).await;
            }
        };
        if page.kind == EventBatchKind::SnapshotRequired {
            snapshot_reason = Some(
                page.reason
                    .unwrap_or_else(|| "snapshot_required".to_string()),
            );
            break;
        }
        for event in &page.events {
            let params = match serde_json::to_value(HubEventNotification {
                session_id: session_id.clone(),
                event: event.clone(),
            }) {
                Ok(p) => p,
                Err(_) => continue,
            };
            let n = notification(methods::HUB_EVENT, params);
            if !send_value(out_tx, &n).await {
                return false;
            }
        }
        if let Some(next) = page.next_cursor {
            cursor = Some(next);
        }
        if !page.has_more {
            break;
        }
        pages += 1;
        if pages >= REPLAY_MAX_PAGES {
            snapshot_reason = Some("replay_limit_exceeded".to_string());
            break;
        }
    }

    if let Some(reason) = snapshot_reason {
        let params = serde_json::to_value(HubSnapshotRequired {
            session_id: session_id.clone(),
            reason,
        })
        .unwrap_or_else(|_| json!({"sessionId": session_id}));
        let n = notification(methods::HUB_SNAPSHOT_REQUIRED, params);
        return send_value(out_tx, &n).await;
    }

    // A connection keeps at most one subscription per session.
    let previous: Vec<u64> = subs
        .iter()
        .filter(|(sid, _)| sid == &session_id)
        .map(|(_, sub_id)| *sub_id)
        .collect();
    subs.retain(|(sid, _)| sid != &session_id);
    for old_id in previous {
        let _ = remove_subscription(state, &session_id, old_id).await;
    }

    let sub_id = state.next_sub_id();
    let (sub_tx, mut sub_rx) = mpsc::channel::<String>(SUBSCRIBER_BUFFER);
    {
        let mut guard = state.subscribers.write().await;
        guard.entry(session_id.clone()).or_default().insert(
            sub_id,
            Subscriber {
                tx: sub_tx,
                conn_tx: out_tx.clone(),
            },
        );
    }
    subs.push((session_id.clone(), sub_id));

    let conn_tx = out_tx.clone();
    tokio::spawn(async move {
        while let Some(frame) = sub_rx.recv().await {
            if conn_tx.send(frame).await.is_err() {
                break;
            }
        }
    });

    let cursor_value = cursor
        .map(|c| serde_json::to_value(c).unwrap_or(Value::Null))
        .unwrap_or(Value::Null);
    let subscribed = json!({
        "sessionId": session_id,
        "cursor": cursor_value,
    });
    let n = notification(methods::HUB_SUBSCRIBED, subscribed.clone());
    if !send_value(out_tx, &n).await {
        return false;
    }
    // If the request carries an id, also answer it as an RPC response.
    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, subscribed)).await,
        None => true,
    }
}

/// Whether a `client.subscribe` / `client.unsubscribe` names a scope rather
/// than a session.
fn is_scope_subscribe(params: &Value) -> bool {
    params.get("scope").and_then(Value::as_str) == Some("namespace")
}

/// The scope a caller is told of by a subscription that names `namespace`:
/// that namespace when it may (an administrator any, another caller only its
/// own); a caller that names none is told of its own's — an administrator of
/// every namespace's.
fn resolve_scope(caller: &Caller, namespace: Option<&str>) -> Result<ListScope, &'static str> {
    match namespace.map(str::trim).filter(|ns| !ns.is_empty()) {
        Some(namespace) if !caller.can_access_namespace(namespace) => Err("forbidden_namespace"),
        Some(namespace) => Ok(Some(namespace.to_string())),
        None => Ok(caller.namespace().map(str::to_string)),
    }
}

/// `client.subscribe` with `scope: "namespace"`: from now on the connection
/// is told (`hub.sessions.changed`) when a session of the scope changes in a
/// way a list's row shows. Acknowledged as `hub.subscribed` with the scope.
async fn handle_scope_subscribe(
    state: &AppState,
    caller: &Caller,
    out_tx: &mpsc::Sender<String>,
    subs: &mut Vec<(String, u64)>,
    id: Option<String>,
    params: Value,
) -> bool {
    let parsed: ClientSubscribeScopeParams = match serde_json::from_value(params) {
        Ok(parsed) => parsed,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };
    let scope = match resolve_scope(caller, parsed.namespace.as_deref()) {
        Ok(scope) => scope,
        Err(code) => {
            let n = notification(
                methods::HUB_ERROR,
                json!({"code": code, "message": "the scope cannot be subscribed to"}),
            );
            return send_value(out_tx, &n).await;
        }
    };
    let key = list_changes::scope_key(&scope);
    let held = subs
        .iter()
        .filter(|(k, _)| list_changes::scope_of_key(k).is_some())
        .count();
    if !subs.iter().any(|(k, _)| k == &key) && held >= MAX_SCOPE_SUBSCRIPTIONS_PER_CONNECTION {
        let n = notification(
            methods::HUB_ERROR,
            json!({
                "code": "too_many_subscriptions",
                "message": format!(
                    "a connection may be told of at most {MAX_SCOPE_SUBSCRIPTIONS_PER_CONNECTION} scopes"
                ),
            }),
        );
        return send_value(out_tx, &n).await;
    }
    // A connection keeps at most one subscription to a scope.
    let previous: Vec<u64> = subs
        .iter()
        .filter(|(k, _)| k == &key)
        .map(|(_, sub_id)| *sub_id)
        .collect();
    subs.retain(|(k, _)| k != &key);
    for old_id in &previous {
        list_changes::remove_watcher(state, &scope, *old_id).await;
    }
    let sub_id = state.next_sub_id();
    list_changes::add_watcher(
        state,
        &scope,
        sub_id,
        ListWatcher {
            conn_tx: out_tx.clone(),
        },
    )
    .await;
    subs.push((key, sub_id));
    let acknowledged = json!({"scope": "namespace", "namespace": scope});
    let n = notification(methods::HUB_SUBSCRIBED, acknowledged.clone());
    if !send_value(out_tx, &n).await {
        return false;
    }
    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, acknowledged)).await,
        None => true,
    }
}

async fn handle_scope_unsubscribe(
    state: &AppState,
    caller: &Caller,
    out_tx: &mpsc::Sender<String>,
    subs: &mut Vec<(String, u64)>,
    id: Option<String>,
    params: Value,
) -> bool {
    let parsed: ClientSubscribeScopeParams =
        serde_json::from_value(params).unwrap_or(ClientSubscribeScopeParams {
            scope: "namespace".to_string(),
            namespace: None,
        });
    if let Ok(scope) = resolve_scope(caller, parsed.namespace.as_deref()) {
        let key = list_changes::scope_key(&scope);
        let previous: Vec<u64> = subs
            .iter()
            .filter(|(k, _)| k == &key)
            .map(|(_, sub_id)| *sub_id)
            .collect();
        subs.retain(|(k, _)| k != &key);
        for sub_id in &previous {
            list_changes::remove_watcher(state, &scope, *sub_id).await;
        }
    }
    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UnsubscribeParams {
    session_id: String,
}

async fn handle_unsubscribe(
    state: &AppState,
    caller: &Caller,
    out_tx: &mpsc::Sender<String>,
    subs: &mut Vec<(String, u64)>,
    id: Option<String>,
    params: Value,
) -> bool {
    if is_scope_subscribe(&params) {
        return handle_scope_unsubscribe(state, caller, out_tx, subs, id, params).await;
    }
    let p: UnsubscribeParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };
    let to_remove: Vec<u64> = subs
        .iter()
        .filter(|(sid, _)| sid == &p.session_id)
        .map(|(_, sub_id)| *sub_id)
        .collect();
    subs.retain(|(sid, _)| sid != &p.session_id);
    for sub_id in &to_remove {
        let _ = remove_subscription(state, &p.session_id, *sub_id).await;
    }
    match id {
        Some(id) => send_value(out_tx, &rpc_result(&id, json!({"ok": true}))).await,
        None => true,
    }
}

/// `client.prompt` params. Client-supplied `cwd` is ignored (H-01): dispatch
/// always uses the session's configured `cwd`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientPromptParams {
    session_id: String,
    prompt: String,
    #[serde(default)]
    command_id: Option<String>,
    #[serde(default)]
    client_message_id: Option<String>,
    /// Optional attachment refs (F-05), validated like the REST prompt path.
    #[serde(default)]
    attachments: Option<Vec<berry_protocol::AttachmentRef>>,
}

async fn handle_client_prompt(
    state: &AppState,
    caller: &Caller,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let p: ClientPromptParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };
    match crate::http::dispatch_prompt(
        state,
        caller,
        &p.session_id,
        &p.prompt,
        p.command_id.as_deref(),
        p.client_message_id.as_deref(),
        p.attachments.as_deref().unwrap_or(&[]),
    )
    .await
    {
        Ok(resp) => match (id, serde_json::to_value(resp)) {
            (Some(id), Ok(v)) => send_value(out_tx, &rpc_result(&id, v)).await,
            _ => true,
        },
        Err(err) => match id {
            Some(id) => send_value(out_tx, &rpc_error(&id, &err.code, &err.message)).await,
            None => {
                let n = notification(
                    methods::HUB_ERROR,
                    json!({"code": err.code, "message": err.message}),
                );
                send_value(out_tx, &n).await
            }
        },
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClientCancelParams {
    session_id: String,
    #[serde(default)]
    command_id: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

async fn handle_client_cancel(
    state: &AppState,
    caller: &Caller,
    out_tx: &mpsc::Sender<String>,
    id: Option<String>,
    params: Value,
) -> bool {
    let p: ClientCancelParams = match serde_json::from_value(params) {
        Ok(p) => p,
        Err(err) => {
            return match id {
                Some(id) => {
                    send_value(out_tx, &rpc_error(&id, "invalid_params", &err.to_string())).await
                }
                None => true,
            };
        }
    };
    match crate::http::dispatch_cancel(
        state,
        caller,
        &p.session_id,
        p.command_id.as_deref(),
        p.reason.as_deref(),
    )
    .await
    {
        Ok(resp) => match (id, serde_json::to_value(resp)) {
            (Some(id), Ok(v)) => send_value(out_tx, &rpc_result(&id, v)).await,
            _ => true,
        },
        Err(err) => match id {
            Some(id) => send_value(out_tx, &rpc_error(&id, &err.code, &err.message)).await,
            None => {
                let n = notification(
                    methods::HUB_ERROR,
                    json!({"code": err.code, "message": err.message}),
                );
                send_value(out_tx, &n).await
            }
        },
    }
}
