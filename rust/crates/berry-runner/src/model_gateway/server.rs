//! HTTP side of the embedded model gateway: one loopback listener that
//! accepts Anthropic Messages, OpenAI Responses, Google Gemini and OpenAI
//! Chat requests, converts them to the route's upstream protocol and streams
//! the answer back in the caller's protocol.

use std::collections::VecDeque;
use std::convert::Infallible;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{Value, json};

use super::ir::{GatewayResponse, Protocol, error_envelope, estimate_tokens};
use super::requests::{encode_request, parse_inbound, upstream_url};
use super::responses::{
    content_type_for, error_sse_events, keepalive_event, parse_upstream_response,
    parse_upstream_stream, response_sse_events, stream_keepalive,
};
use super::{RouteConfig, RoutesConfig};

/// Largest request body accepted from a caller. Matches the hub relay's own
/// cap (`berry_hub::relay::MAX_BODY_BYTES`) so a large Claude Code / Codex
/// turn is not cut at axum's 2 MiB default before the engine sees it.
pub const MAX_REQUEST_BODY_BYTES: usize = 32 * 1024 * 1024;

/// Shared state of one gateway listener. The route table is replaced in
/// place when the hub dispatches new routes (`hub.gateway.configure`), so
/// route/key changes take effect without restarting the runner.
#[derive(Debug)]
pub struct GatewayState {
    config: std::sync::RwLock<RoutesConfig>,
    token: std::sync::RwLock<Option<String>>,
    /// Token the hub's relay calls this gateway with (`hub.gateway.configure`).
    relay_token: std::sync::RwLock<Option<String>>,
    /// `<hub>/api/v1/relay`: where a route served by another runtime forwards
    /// its calls (`relay_via_hub`).
    relay_base_url: std::sync::RwLock<Option<String>>,
    /// Whether this listener is bound on loopback (a managed gateway there
    /// accepts the agent's own session token; the hub relay validates it).
    loopback: AtomicBool,
    pub client: reqwest::Client,
}

impl GatewayState {
    pub fn new(config: RoutesConfig, token: Option<String>) -> Result<Self, String> {
        config.validate()?;
        let token = token
            .or_else(|| config.token.clone())
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty());
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(std::time::Duration::from_secs(15))
            .pool_idle_timeout(std::time::Duration::from_secs(90))
            .read_timeout(std::time::Duration::from_secs(180))
            .build()
            .map_err(|err| format!("model gateway http client: {err}"))?;
        Ok(Self {
            config: std::sync::RwLock::new(config),
            token: std::sync::RwLock::new(token),
            relay_token: std::sync::RwLock::new(None),
            relay_base_url: std::sync::RwLock::new(None),
            loopback: AtomicBool::new(true),
            client,
        })
    }

    pub fn set_loopback(&self, value: bool) {
        self.loopback.store(value, Ordering::Relaxed);
    }

    fn is_loopback(&self) -> bool {
        self.loopback.load(Ordering::Relaxed)
    }

    pub fn routes_len(&self) -> usize {
        self.config
            .read()
            .map(|guard| guard.routes.len())
            .unwrap_or(0)
    }

    pub fn config(&self) -> RoutesConfig {
        self.config
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }

    fn route_for(&self, model: &str, source_id: Option<&str>) -> Option<RouteConfig> {
        let guard = self.config.read().ok()?;
        if let Some(source_id) = source_id {
            let routes = RoutesConfig {
                token: None,
                routes: guard
                    .routes
                    .iter()
                    .filter(|route| route.source_id.as_deref() == Some(source_id))
                    .cloned()
                    .collect(),
            };
            return routes.route_for(model).cloned();
        }
        guard.route_for(model).cloned()
    }

    fn token(&self) -> Option<String> {
        self.token.read().ok().and_then(|guard| guard.clone())
    }

    fn relay_token(&self) -> Option<String> {
        self.relay_token.read().ok().and_then(|guard| guard.clone())
    }

    /// Replace the route table atomically after validating it; the local
    /// caller token is kept, and a pushed hub relay token / relay base URL
    /// replaces the one before it.
    pub fn apply_dispatch(
        &self,
        config: RoutesConfig,
        relay_token: Option<String>,
        relay_base_url: Option<String>,
    ) -> Result<usize, String> {
        config.validate()?;
        let mut guard = self
            .config
            .write()
            .map_err(|_| "gateway routes lock poisoned".to_string())?;
        let applied = config.routes.len();
        guard.routes = config.routes;
        if let Some(relay_token) = relay_token
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty())
            && let Ok(mut stored) = self.relay_token.write()
        {
            *stored = Some(relay_token);
        }
        if let Some(base_url) = relay_base_url
            .map(|url| url.trim().trim_end_matches('/').to_string())
            .filter(|url| !url.is_empty())
            && let Ok(mut stored) = self.relay_base_url.write()
        {
            *stored = Some(base_url);
        }
        Ok(applied)
    }

    fn relay_base_url(&self) -> Option<String> {
        self.relay_base_url
            .read()
            .ok()
            .and_then(|guard| guard.clone())
    }

    /// [`apply_dispatch`] without a hub relay token (static/tests).
    pub fn replace_routes(&self, config: RoutesConfig) -> Result<usize, String> {
        self.apply_dispatch(config, None, None)
    }
}

pub fn router(state: Arc<GatewayState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/models", get(list_models))
        .route("/models", get(list_models))
        .fallback(any(handle))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BODY_BYTES))
        .with_state(state)
}

/// Bind and serve until the process exits. Returns an error only when the
/// listener cannot be bound (the caller logs it as a warning).
pub async fn serve(bind: &str, state: Arc<GatewayState>) -> Result<(), String> {
    serve_with_port_file(bind, state, None).await
}

/// [`serve`] that also records the actually bound loopback address into
/// `port_file` (for dynamic `127.0.0.1:0` binds used by A/B slots).
pub async fn serve_with_port_file(
    bind: &str,
    state: Arc<GatewayState>,
    port_file: Option<std::path::PathBuf>,
) -> Result<(), String> {
    // A previous engine may still be letting go of the port for a moment
    // (a runner swap while a bridge helped out), so an address-in-use bind
    // is retried instead of giving up for the rest of the process life.
    let mut waits = 0u32;
    let listener = loop {
        match tokio::net::TcpListener::bind(bind).await {
            Ok(listener) => break listener,
            Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
                if waits == 0 || waits.is_multiple_of(15) {
                    tracing::warn!(
                        bind = %bind,
                        error = %err,
                        waited_secs = waits * 2,
                        "embedded model gateway port is in use; retrying"
                    );
                }
                waits += 1;
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
            Err(err) => return Err(format!("bind {bind}: {err}")),
        }
    };
    let addr = listener
        .local_addr()
        .map(|addr| addr.to_string())
        .unwrap_or_else(|_| bind.to_string());
    if let Some(path) = port_file.as_ref() {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Err(err) = std::fs::write(path, format!("{addr}\n")) {
            tracing::warn!(path = %path.display(), error = %err, "could not record model gateway port file");
        }
    }
    tracing::info!(
        bind = %addr,
        routes = state.routes_len(),
        "embedded model gateway listening"
    );
    axum::serve(listener, router(state))
        .await
        .map_err(|err| err.to_string())
}

async fn health(State(state): State<Arc<GatewayState>>) -> Response {
    Json(json!({
        "status": "ok",
        "service": "berry-model-gateway",
        "runtime": "berry-agent-runtime",
        "routes": state.routes_len()
    }))
    .into_response()
}

async fn list_models(
    State(state): State<Arc<GatewayState>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    if !authorized(&state, &headers, &uri) {
        return error_response(
            Protocol::Responses,
            StatusCode::UNAUTHORIZED,
            "the model gateway token is not accepted",
            "gateway-unauthorized",
        );
    }
    let config = state.config();
    let data: Vec<Value> = config
        .routes
        .iter()
        .map(|route| {
            json!({
                "id": route.model,
                "object": "model",
                "created": 0,
                "owned_by": "berry-agent-runtime"
            })
        })
        .collect();
    Json(json!({"object": "list", "data": data})).into_response()
}

/// What an inbound request path says: protocol, model (Gemini path) and
/// whether it asks for a stream.
struct Inbound {
    protocol: Protocol,
    path_model: Option<String>,
    stream_hint: bool,
}

fn classify(path: &str) -> Option<Inbound> {
    let trimmed = path.trim_end_matches('/');
    if trimmed.ends_with("/messages/count_tokens") {
        return None; // handled before classify
    }
    if trimmed == "/v1/messages" || trimmed == "/messages" {
        return Some(Inbound {
            protocol: Protocol::Anthropic,
            path_model: None,
            stream_hint: false,
        });
    }
    if trimmed == "/v1/responses" || trimmed == "/responses" {
        return Some(Inbound {
            protocol: Protocol::Responses,
            path_model: None,
            stream_hint: false,
        });
    }
    if trimmed == "/v1/chat/completions" || trimmed == "/chat/completions" {
        return Some(Inbound {
            protocol: Protocol::Chat,
            path_model: None,
            stream_hint: false,
        });
    }
    if let Some((prefix, rest)) = trimmed.rsplit_once("/models/")
        && (prefix.is_empty()
            || prefix.ends_with("/v1beta")
            || prefix.ends_with("/v1")
            || prefix.ends_with("/genai"))
        && let Some((model, method)) = rest.split_once(':')
        && matches!(method, "generateContent" | "streamGenerateContent")
    {
        return Some(Inbound {
            protocol: Protocol::Gemini,
            path_model: Some(model.to_string()),
            stream_hint: method == "streamGenerateContent",
        });
    }
    None
}

fn candidate_tokens(headers: &HeaderMap, uri: &Uri) -> Vec<String> {
    let mut tokens = Vec::new();
    if let Some(value) = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        && let Some(token) = value.strip_prefix("Bearer ").map(str::trim)
        && !token.is_empty()
    {
        tokens.push(token.to_string());
    }
    for name in ["x-api-key", "x-goog-api-key"] {
        if let Some(value) = headers.get(name).and_then(|value| value.to_str().ok())
            && !value.trim().is_empty()
        {
            tokens.push(value.trim().to_string());
        }
    }
    if let Some(query) = uri.query() {
        for pair in query.split('&') {
            if let Some(value) = pair.strip_prefix("key=")
                && !value.is_empty()
            {
                tokens.push(value.to_string());
            }
        }
    }
    tokens
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn authorized(state: &GatewayState, headers: &HeaderMap, uri: &Uri) -> bool {
    let relay = state.relay_token();
    let local = state.token();
    if relay.is_none() && local.is_none() {
        return true;
    }
    let candidates = candidate_tokens(headers, uri);
    let matches = |expected: &str| {
        candidates
            .iter()
            .any(|token| constant_time_eq(token.as_bytes(), expected.as_bytes()))
    };
    // A hub-managed gateway on loopback takes the agent's own session token:
    // direct routes ignore it and relay routes pass it on to the hub relay,
    // which is where sessions are authenticated.
    if state.is_loopback() && relay.is_some() && !candidates.is_empty() {
        return true;
    }
    relay.as_deref().is_some_and(matches) || local.as_deref().is_some_and(matches)
}

fn kind_for(status: StatusCode) -> &'static str {
    match status.as_u16() {
        400 => "invalid_request_error",
        401 => "authentication_error",
        403 => "permission_error",
        404 => "not_found_error",
        429 => "rate_limit_error",
        529 => "overloaded_error",
        code if code >= 500 => "api_error",
        _ => "invalid_request_error",
    }
}

fn error_response(protocol: Protocol, status: StatusCode, message: &str, code: &str) -> Response {
    let mut body = error_envelope(protocol, kind_for(status), message, Some(code));
    if protocol == Protocol::Gemini
        && let Some(error) = body.get_mut("error").and_then(Value::as_object_mut)
    {
        error.insert("code".to_string(), json!(status.as_u16()));
    }
    (status, Json(body)).into_response()
}

/// An agent's channel-scoped endpoint: `/s/{sourceId}/v1/messages` says the
/// channel directly (the hub relay uses `x-berry-source-id` instead). Returns
/// the source id and the path without the prefix.
fn split_source_path(raw: &str) -> (Option<String>, String) {
    if let Some(rest) = raw.strip_prefix("/s/")
        && let Some((source, tail)) = rest.split_once('/')
    {
        let source = source.trim();
        if !source.is_empty()
            && source
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
        {
            return (Some(source.to_string()), format!("/{tail}"));
        }
    }
    (None, raw.to_string())
}

async fn handle(
    State(state): State<Arc<GatewayState>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let raw_path = uri.path().to_string();
    let (path_source, path) = split_source_path(&raw_path);
    if method != Method::POST {
        return error_response(
            Protocol::Responses,
            StatusCode::METHOD_NOT_ALLOWED,
            "method not allowed",
            "method-not-allowed",
        );
    }
    if path
        .trim_end_matches('/')
        .ends_with("/messages/count_tokens")
    {
        if !authorized(&state, &headers, &uri) {
            return error_response(
                Protocol::Anthropic,
                StatusCode::UNAUTHORIZED,
                "the model gateway token is not accepted",
                "gateway-unauthorized",
            );
        }
        let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        return Json(json!({"input_tokens": estimate_tokens(&value)})).into_response();
    }
    let Some(inbound) = classify(&path) else {
        return error_response(
            Protocol::Anthropic,
            StatusCode::NOT_FOUND,
            "no such model gateway endpoint",
            "gateway-not-found",
        );
    };
    let protocol = inbound.protocol;
    if !authorized(&state, &headers, &uri) {
        return error_response(
            protocol,
            StatusCode::UNAUTHORIZED,
            "the model gateway token is not accepted",
            "gateway-unauthorized",
        );
    }
    let Ok(body_json) = serde_json::from_slice::<Value>(&body) else {
        return error_response(
            protocol,
            StatusCode::BAD_REQUEST,
            "the request body is not JSON",
            "invalid-json",
        );
    };
    let model_for_route = inbound.path_model.clone().or_else(|| {
        body_json
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    let Some(model_name) = model_for_route.filter(|model| !model.trim().is_empty()) else {
        return error_response(
            protocol,
            StatusCode::BAD_REQUEST,
            "the request names no model",
            "model-required",
        );
    };
    let source_hint_owned = headers
        .get("x-berry-source-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|source| !source.is_empty())
        .map(str::to_string)
        .or(path_source);
    let source_hint = source_hint_owned.as_deref();
    let Some(route) = state.route_for(&model_name, source_hint) else {
        return error_response(
            protocol,
            StatusCode::NOT_FOUND,
            &format!("no gateway route for model {model_name}"),
            "model-route-not-found",
        );
    };
    if route.relay_via_hub {
        return forward_via_hub(&state, &uri, &path, &headers, &body, protocol, &route).await;
    }
    let Some(upstream_protocol) = Protocol::parse(&route.upstream_protocol) else {
        return error_response(
            protocol,
            StatusCode::INTERNAL_SERVER_ERROR,
            "the route names an unknown upstream protocol",
            "route-misconfigured",
        );
    };
    let upstream_model = route
        .upstream_model
        .clone()
        .filter(|model| !model.trim().is_empty())
        .unwrap_or_else(|| model_name.clone());
    let Ok(upstream_key) = resolve_key(&route) else {
        return error_response(
            protocol,
            StatusCode::INTERNAL_SERVER_ERROR,
            "the gateway route has no usable upstream api key",
            "route-key-missing",
        );
    };
    let mut request = match parse_inbound(
        protocol,
        &body_json,
        inbound.path_model.as_deref(),
        inbound.stream_hint,
    ) {
        Ok(request) => request,
        Err(err) => {
            return error_response(protocol, StatusCode::BAD_REQUEST, &err, "invalid-request");
        }
    };
    request.model = upstream_model.clone();
    let wants_stream = request.stream || inbound.stream_hint;

    if upstream_protocol == protocol {
        return passthrough(
            &state,
            &method,
            &path,
            &headers,
            &body,
            protocol,
            &upstream_model,
            &upstream_key,
            &route,
            wants_stream,
        )
        .await;
    }

    let upstream_body = encode_request(upstream_protocol, &request, wants_stream);
    let url = match upstream_url(
        upstream_protocol,
        &route.base_url,
        &upstream_model,
        wants_stream,
    ) {
        Ok(url) => url,
        Err(err) => {
            return error_response(
                protocol,
                StatusCode::INTERNAL_SERVER_ERROR,
                &err,
                "route-misconfigured",
            );
        }
    };
    let mut builder = state
        .client
        .post(&url)
        .header("content-type", "application/json")
        .json(&upstream_body);
    builder = with_upstream_auth(builder, upstream_protocol, &upstream_key, &headers);
    if wants_stream {
        // Berry 2.1 (`2.1-W2-02`): ALWAYS await upstream HTTP status headers
        // BEFORE emitting `200 OK` SSE for ALL protocols (including Anthropic).
        // That ensures upstream `429`/`5xx`/`401` errors keep their true HTTP
        // status code so Hub relay & circuit breakers can fail over cleanly
        // instead of being trapped inside a 200 SSE stream.
        let response = match builder.send().await {
            Ok(response) => response,
            Err(err) => {
                return error_response(
                    protocol,
                    StatusCode::BAD_GATEWAY,
                    &format!("the upstream gateway could not be reached: {err}"),
                    "gateway-unreachable",
                );
            }
        };
        let status =
            StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if !status.is_success() {
            let bytes = response.bytes().await.unwrap_or_default();
            let message = upstream_error_message(status, &bytes);
            return error_response(protocol, status, &message, "upstream-error");
        }
        // The upstream was asked to stream, so its headers arrive at once;
        // answer the caller with SSE headers now and read/convert the stream
        // in the body, sending periodic keepalives while it is still silent.
        let future: Pin<Box<dyn Future<Output = Result<GatewayResponse, String>> + Send>> =
            Box::pin(async move {
                let bytes = response
                    .bytes()
                    .await
                    .map_err(|err| format!("the upstream stream broke: {err}"))?;
                parse_upstream_stream(upstream_protocol, &bytes)
            });
        let stream = gateway_stream(future, protocol, upstream_model);
        return sse_response(Body::from_stream(stream));
    }
    let response = match builder.send().await {
        Ok(response) => response,
        Err(err) => {
            return error_response(
                protocol,
                StatusCode::BAD_GATEWAY,
                &format!("the upstream gateway could not be reached: {err}"),
                "gateway-unreachable",
            );
        }
    };
    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let bytes = response.bytes().await.unwrap_or_default();
    if !status.is_success() {
        let message = upstream_error_message(status, &bytes);
        return error_response(protocol, status, &message, "upstream-error");
    }
    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(_) => {
            return error_response(
                protocol,
                StatusCode::BAD_GATEWAY,
                "the upstream gateway answered something that is not JSON",
                "gateway-bad-response",
            );
        }
    };
    let mut converted = match parse_upstream_response(upstream_protocol, &value) {
        Ok(response) => response,
        Err(message) => {
            return error_response(
                protocol,
                StatusCode::BAD_GATEWAY,
                &message,
                "gateway-bad-response",
            );
        }
    };
    if converted.model.is_empty() {
        converted.model = model_name.clone();
    }
    Json(super::responses::encode_response_json(
        protocol,
        &converted,
        &model_name,
    ))
    .into_response()
}

/// Forward a call for a channel served by another runtime to the hub relay
/// (`{relayBase}/{agent}/{sourceId}/{tail}`), keeping the agent's own headers
/// (its session relay token) and body as they came. The hub relay validates
/// the session, audits it, and hands the call to the serving runtime.
async fn forward_via_hub(
    state: &GatewayState,
    uri: &Uri,
    path: &str,
    headers: &HeaderMap,
    body: &Bytes,
    protocol: Protocol,
    route: &RouteConfig,
) -> Response {
    let Some(base) = state.relay_base_url() else {
        return error_response(
            protocol,
            StatusCode::INTERNAL_SERVER_ERROR,
            "the gateway has no hub relay address",
            "route-misconfigured",
        );
    };
    let Some(agent) = route
        .relay_agent
        .as_deref()
        .map(str::trim)
        .filter(|agent| !agent.is_empty())
    else {
        return error_response(
            protocol,
            StatusCode::INTERNAL_SERVER_ERROR,
            "the relay route names no agent",
            "route-misconfigured",
        );
    };
    let Some(source_id) = route
        .source_id
        .as_deref()
        .map(str::trim)
        .filter(|source| !source.is_empty())
    else {
        return error_response(
            protocol,
            StatusCode::INTERNAL_SERVER_ERROR,
            "the relay route names no channel",
            "route-misconfigured",
        );
    };
    let tail = path.trim_start_matches('/');
    let query = uri
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    let url = format!("{base}/{agent}/{source_id}/{tail}{query}");
    let mut builder = state.client.post(&url).body(body.clone());
    for (name, value) in headers.iter() {
        let lower = name.as_str();
        if matches!(
            lower,
            "host"
                | "content-length"
                | "connection"
                | "transfer-encoding"
                | "upgrade"
                | "accept-encoding"
        ) || lower.starts_with("x-berry-")
        {
            continue;
        }
        builder = builder.header(name, value);
    }
    let response = match builder.send().await {
        Ok(response) => response,
        Err(err) => {
            return error_response(
                protocol,
                StatusCode::BAD_GATEWAY,
                &format!("the hub relay could not be reached: {err}"),
                "gateway-unreachable",
            );
        }
    };
    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out = Response::builder().status(status);
    for (name, value) in response.headers().iter() {
        let lower = name.as_str();
        if matches!(
            lower,
            "content-length" | "connection" | "transfer-encoding" | "upgrade" | "accept-encoding"
        ) {
            continue;
        }
        out = out.header(name, value);
    }
    let stream = response
        .bytes_stream()
        .map(|item| item.map_err(|err| std::io::Error::other(err.to_string())));
    out.body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

fn resolve_key(route: &RouteConfig) -> Result<String, String> {
    if let Some(key) = route
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty())
    {
        return Ok(key.to_string());
    }
    if let Some(name) = route
        .api_key_env
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        && let Ok(value) = std::env::var(name)
        && !value.trim().is_empty()
    {
        return Ok(value.trim().to_string());
    }
    if let Some(path) = route
        .api_key_file
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
    {
        let value = std::fs::read_to_string(path).map_err(|err| format!("{path}: {err}"))?;
        let value = value.trim();
        if !value.is_empty() {
            return Ok(value.to_string());
        }
    }
    Err("route has no api_key_env/api_key_file".to_string())
}

fn with_upstream_auth(
    builder: reqwest::RequestBuilder,
    protocol: Protocol,
    key: &str,
    inbound_headers: &HeaderMap,
) -> reqwest::RequestBuilder {
    match protocol {
        Protocol::Anthropic => {
            let version = inbound_headers
                .get("anthropic-version")
                .and_then(|value| value.to_str().ok())
                .unwrap_or("2023-06-01");
            let mut builder = builder
                .header("x-api-key", key)
                .header("anthropic-version", version);
            // Claude Code turns 1M context, interleaved thinking, prompt
            // caching etc. on through anthropic-beta; dropping the header
            // would make those features silently disappear at the gateway.
            for value in inbound_headers.get_all("anthropic-beta") {
                if let Ok(beta) = value.to_str() {
                    builder = builder.header("anthropic-beta", beta);
                }
            }
            builder
        }
        Protocol::Responses | Protocol::Chat => {
            builder.header("authorization", format!("Bearer {key}"))
        }
        Protocol::Gemini => builder.header("x-goog-api-key", key),
    }
}

fn upstream_error_message(status: StatusCode, bytes: &[u8]) -> String {
    if let Ok(value) = serde_json::from_slice::<Value>(bytes)
        && let Some(message) = value
            .pointer("/error/message")
            .and_then(Value::as_str)
            .or_else(|| value.get("message").and_then(Value::as_str))
    {
        return message.to_string();
    }
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        format!("the upstream gateway answered {status}")
    } else {
        trimmed.chars().take(240).collect()
    }
}

#[allow(clippy::too_many_arguments)]
async fn passthrough(
    state: &GatewayState,
    _method: &Method,
    _path: &str,
    headers: &HeaderMap,
    body: &Bytes,
    protocol: Protocol,
    upstream_model: &str,
    upstream_key: &str,
    route: &RouteConfig,
    stream: bool,
) -> Response {
    // For Gemini the upstream path carries the model and stream mode; the
    // other protocols forward the body exactly as it came.
    let mut forward_body = body.clone();
    if protocol == Protocol::Gemini {
        // Rewrite the model in the path (upstream_url builds the path) and
        // leave the JSON body untouched.
    } else if let Ok(mut value) = serde_json::from_slice::<Value>(body)
        && value.get("model").and_then(Value::as_str) != Some(upstream_model)
    {
        value["model"] = json!(upstream_model);
        forward_body = Bytes::from(serde_json::to_vec(&value).unwrap_or_default());
    }
    let url = match upstream_url(protocol, &route.base_url, upstream_model, stream) {
        Ok(url) => url,
        Err(err) => {
            return error_response(
                protocol,
                StatusCode::INTERNAL_SERVER_ERROR,
                &err,
                "route-misconfigured",
            );
        }
    };
    let mut builder = state
        .client
        .post(&url)
        .header("content-type", "application/json")
        .body(forward_body);
    builder = with_upstream_auth(builder, protocol, upstream_key, headers);
    if protocol != Protocol::Gemini
        && let Some(accept) = headers.get("accept")
    {
        builder = builder.header("accept", accept);
    }
    let response = match builder.send().await {
        Ok(response) => response,
        Err(err) => {
            return error_response(
                protocol,
                StatusCode::BAD_GATEWAY,
                &format!("the upstream gateway could not be reached: {err}"),
                "gateway-unreachable",
            );
        }
    };
    let status =
        StatusCode::from_u16(response.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if !status.is_success() {
        let bytes = response.bytes().await.unwrap_or_default();
        let message = upstream_error_message(status, &bytes);
        return error_response(protocol, status, &message, "upstream-error");
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_else(|| content_type_for(protocol, stream))
        .to_string();
    let stream_body = response
        .bytes_stream()
        .map(|item| item.map_err(|err| std::io::Error::other(err.to_string())));
    Response::builder()
        .status(status)
        .header("content-type", content_type)
        .header("cache-control", "no-cache")
        .body(Body::from_stream(stream_body))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

fn sse_response(body: Body) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-cache")
        .header("x-accel-buffering", "no")
        .body(body)
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

enum StreamPhase {
    Start {
        future: Pin<Box<dyn Future<Output = Result<GatewayResponse, String>> + Send>>,
        initial_ping: Option<Bytes>,
        inbound: Protocol,
        model: String,
    },
    Emit(VecDeque<Bytes>),
}

fn gateway_stream(
    future: Pin<Box<dyn Future<Output = Result<GatewayResponse, String>> + Send>>,
    inbound: Protocol,
    model: String,
) -> impl futures_util::Stream<Item = Result<Bytes, Infallible>> + Send {
    let initial_ping = keepalive_event(inbound).into_iter().next();
    let state = StreamPhase::Start {
        future,
        initial_ping,
        inbound,
        model,
    };
    futures_util::stream::unfold(Some(state), |state| async move {
        let mut phase = state?;
        loop {
            match phase {
                StreamPhase::Start {
                    mut future,
                    initial_ping,
                    inbound,
                    model,
                } => {
                    if let Some(ping) = initial_ping {
                        return Some((
                            Ok(ping),
                            Some(StreamPhase::Start {
                                future,
                                initial_ping: None,
                                inbound,
                                model,
                            }),
                        ));
                    }
                    let events: VecDeque<Bytes> = {
                        let timer = tokio::time::sleep(std::time::Duration::from_secs(10));
                        tokio::pin!(timer);
                        tokio::select! {
                            result = future.as_mut() => match result {
                                Ok(parsed) => response_sse_events(inbound, &parsed, &model)
                                    .into_iter()
                                    .collect(),
                                Err(message) => error_sse_events(inbound, &message)
                                    .into_iter()
                                    .collect(),
                            },
                            () = &mut timer => {
                                return Some((
                                    Ok(stream_keepalive(inbound)),
                                    Some(StreamPhase::Start {
                                        future,
                                        initial_ping: None,
                                        inbound,
                                        model,
                                    }),
                                ));
                            }
                        }
                    };
                    phase = StreamPhase::Emit(events);
                }
                StreamPhase::Emit(mut events) => match events.pop_front() {
                    Some(event) => {
                        return Some((Ok(event), Some(StreamPhase::Emit(events))));
                    }
                    None => return None,
                },
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classify_recognises_the_four_inbound_protocols() {
        assert_eq!(
            classify("/v1/messages").map(|i| i.protocol),
            Some(Protocol::Anthropic)
        );
        assert_eq!(
            classify("/v1/responses").map(|i| i.protocol),
            Some(Protocol::Responses)
        );
        assert_eq!(
            classify("/v1/chat/completions").map(|i| i.protocol),
            Some(Protocol::Chat)
        );
        assert!(
            classify("/v1/completions").is_none(),
            "legacy text completions are not Chat Completions"
        );
        let gemini = classify("/v1beta/models/gemini-4-hydrogen:streamGenerateContent").unwrap();
        assert_eq!(gemini.protocol, Protocol::Gemini);
        assert_eq!(gemini.path_model.as_deref(), Some("gemini-4-hydrogen"));
        assert!(gemini.stream_hint);
        assert!(classify("/v1/messages/count_tokens").is_none());
    }

    #[test]
    fn routes_match_exact_then_prefix_then_wildcard() {
        let config: RoutesConfig = serde_json::from_value(json!({
            "routes": [
                {"model": "gpt-*", "upstream_protocol": "openai-responses", "base_url": "https://a", "api_key_env": "A"},
                {"model": "gemini-4-hydrogen", "upstream_protocol": "google-generative-ai", "base_url": "https://b", "api_key_env": "B"},
                {"model": "*", "upstream_protocol": "anthropic-messages", "base_url": "https://c", "api_key_env": "C"}
            ]
        }))
        .unwrap();
        assert_eq!(
            config.route_for("gemini-4-hydrogen").unwrap().base_url,
            "https://b"
        );
        assert_eq!(
            config.route_for("gpt-6.3-astra").unwrap().base_url,
            "https://a"
        );
        assert_eq!(config.route_for("anything").unwrap().base_url, "https://c");
    }

    #[test]
    fn routes_are_replaced_in_place_and_inline_keys_resolve() {
        let state = GatewayState::new(RoutesConfig::default(), None).unwrap();
        assert!(state.route_for("glm-5.4", None).is_none());
        let route = RouteConfig {
            model: "glm-5.4".to_string(),
            upstream_protocol: "anthropic-messages".to_string(),
            base_url: "https://gw.example.com".to_string(),
            upstream_model: None,
            api_key_env: None,
            api_key_file: None,
            api_key: Some("sk-inline".to_string()),
            source_id: Some("src_1".to_string()),
            channel: Some("super".to_string()),
            relay_via_hub: false,
            relay_agent: None,
        };
        assert_eq!(
            state
                .replace_routes(RoutesConfig {
                    token: None,
                    routes: vec![route.clone()],
                })
                .unwrap(),
            1
        );
        let current = state.route_for("glm-5.4", None).unwrap();
        assert_eq!(current.source_id.as_deref(), Some("src_1"));
        assert_eq!(resolve_key(&current).unwrap(), "sk-inline");
        assert_eq!(state.routes_len(), 1);
        let bad = RouteConfig {
            upstream_protocol: "nope".to_string(),
            ..route
        };
        assert!(
            state
                .replace_routes(RoutesConfig {
                    token: None,
                    routes: vec![bad],
                })
                .is_err()
        );
        assert!(
            state.route_for("glm-5.4", None).is_some(),
            "an invalid push leaves the old routes in place"
        );
        state.replace_routes(RoutesConfig::default()).unwrap();
        assert!(state.route_for("glm-5.4", None).is_none());
    }

    #[test]
    fn source_paths_name_the_channel_and_strip_cleanly() {
        assert_eq!(
            split_source_path("/s/src_abc123/v1/messages"),
            (Some("src_abc123".to_string()), "/v1/messages".to_string())
        );
        assert_eq!(
            split_source_path("/v1/messages"),
            (None, "/v1/messages".to_string())
        );
        assert_eq!(
            split_source_path("/s/../etc/v1/messages"),
            (None, "/s/../etc/v1/messages".to_string())
        );
    }

    #[tokio::test]
    async fn a_relay_route_forwards_to_the_hub_relay_with_the_agents_token() {
        use axum::Router;
        use axum::extract::{Request, State};
        use axum::routing::any;
        use std::sync::{Arc, Mutex};

        #[derive(Clone, Default)]
        struct Seen(Arc<Mutex<Vec<String>>>);
        async fn capture(State(seen): State<Seen>, req: Request) -> axum::Json<Value> {
            let (parts, body) = req.into_parts();
            let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap();
            seen.0.lock().unwrap().push(format!(
                "{} {} {} {}",
                parts.method,
                parts.uri,
                parts
                    .headers
                    .get("x-api-key")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or(""),
                String::from_utf8_lossy(&bytes)
            ));
            axum::Json(json!({"ok": true}))
        }
        let seen = Seen::default();
        let hub_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hub_addr = hub_listener.local_addr().unwrap();
        let hub = Router::new()
            .fallback(any(capture))
            .with_state(seen.clone());
        tokio::spawn(async move { axum::serve(hub_listener, hub).await.unwrap() });

        let local = GatewayState::new(RoutesConfig::default(), None).unwrap();
        let applied = local
            .apply_dispatch(
                RoutesConfig {
                    token: None,
                    routes: vec![RouteConfig {
                        model: "remote-model".to_string(),
                        upstream_protocol: "anthropic-messages".to_string(),
                        base_url: String::new(),
                        upstream_model: None,
                        api_key_env: None,
                        api_key_file: None,
                        api_key: None,
                        source_id: Some("src_remote".to_string()),
                        channel: Some("remote".to_string()),
                        relay_via_hub: true,
                        relay_agent: Some("claude".to_string()),
                    }],
                },
                Some("hub-relay-token".to_string()),
                Some(format!("http://{hub_addr}/api/v1/relay")),
            )
            .unwrap();
        assert_eq!(applied, 1);
        let gateway_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gateway_addr = gateway_listener.local_addr().unwrap();
        let local = Arc::new(local);
        let router_app = router(local);
        tokio::spawn(async move { axum::serve(gateway_listener, router_app).await.unwrap() });

        let response = reqwest::Client::new()
            .post(format!(
                "http://{gateway_addr}/s/src_remote/v1/messages?beta=true"
            ))
            .header("x-api-key", "session-relay-token")
            .header("anthropic-version", "2023-06-01")
            .json(&json!({"model": "remote-model", "max_tokens": 8, "messages": []}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["ok"], true);
        let seen = seen.0.lock().unwrap().clone();
        assert_eq!(seen.len(), 1);
        assert!(
            seen[0].contains("POST /api/v1/relay/claude/src_remote/v1/messages?beta=true"),
            "{seen:?}"
        );
        assert!(
            seen[0].contains("session-relay-token"),
            "the agent's session token is kept for the hub relay: {seen:?}"
        );
        assert!(
            seen[0].contains("remote-model"),
            "the body is forwarded as it came: {seen:?}"
        );
    }

    #[tokio::test]
    async fn serve_waits_for_a_busy_port_to_free() {
        let blocker = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind blocker");
        let addr = blocker.local_addr().unwrap().to_string();
        let state = Arc::new(GatewayState::new(RoutesConfig::default(), None).unwrap());
        let bind = addr.clone();
        let server = tokio::spawn(async move { serve(&bind, state).await });
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        assert!(
            !server.is_finished(),
            "a busy port is waited on, not given up"
        );
        drop(blocker);
        let mut bound = false;
        for _ in 0..30 {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            if tokio::net::TcpStream::connect(&addr).await.is_ok() {
                bound = true;
                break;
            }
        }
        assert!(bound, "the gateway binds once the port is free");
        server.abort();
    }
}
