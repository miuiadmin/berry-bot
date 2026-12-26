//! The hub's model relay (E-08): `/api/v1/relay/{agent}/{gateway}/{tail}`.
//!
//! An agent on a machine is pointed here with the session's relay token in
//! the place its protocol puts a key. The relay authenticates the token
//! (stored hashed; bound to one session, its machine and a set of gateways),
//! checks the gateway is one of the token's, opens the gateway's key and
//! streams the call to the gateway — method, path, query, headers and body
//! as they came, with the key where the token was — and the gateway's answer
//! back as it came, status and headers included. Every call (and refusal)
//! is recorded, never with a key, a token or anything that was said.
//!
//! The relay has its own limits (per session, per address, and for callers
//! without a token), so the router's generic guard leaves its path alone.

use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use berry_protocol::{ModelCallAuditRow, dsh_route_address};
use berry_store::RelayTokenRow;
use serde_json::json;

use crate::model_catalog::SourceEntry;
use crate::state::AppState;

/// Largest request body forwarded (32 MiB).
pub const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// How long the gateway may take to answer at all.
pub const FIRST_BYTE_TIMEOUT: Duration = Duration::from_secs(180);
/// How long a started stream may stay silent.
pub const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Longest call overall.
pub const MAX_CALL: Duration = Duration::from_secs(1800);
/// The gateway id of dsh's pointed fixed route: the request's model decides.
pub const FIXED_ROUTE: &str = "fixed";

const HOP_BY_HOP: &[&str] = &[
    "host",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "accept-encoding",
];
const TOKEN_PLACES: &[&str] = &["authorization", "x-api-key", "x-goog-api-key"];
const NOT_FORWARDED_BACK: &[&str] = &[
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "content-length",
    "content-encoding",
];
const PRIVATE_PREFIX: &str = "x-berry-relay-";
/// At most this many keys are limited before the table is cleared whole.
const MAX_LIMITED_KEYS: usize = 10_000;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

struct Bucket {
    tokens: f64,
    at_ms: i64,
}

/// Token-bucket rate limiter (`per_second` refills, `burst` capacity).
pub struct TokenBuckets {
    per_second: f64,
    burst: f64,
    buckets: Mutex<HashMap<String, Bucket>>,
}

impl TokenBuckets {
    pub fn new(per_second: f64, burst: f64) -> Self {
        Self {
            per_second,
            burst,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// Take one token for `key` at `now_ms`; `Err(seconds)` when over budget.
    pub fn check_at(&self, key: &str, now_ms: i64) -> Result<(), u64> {
        let mut buckets = self
            .buckets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if buckets.len() >= MAX_LIMITED_KEYS && !buckets.contains_key(key) {
            buckets.clear();
        }
        let bucket = buckets.entry(key.to_string()).or_insert(Bucket {
            tokens: self.burst,
            at_ms: now_ms,
        });
        let elapsed = (now_ms.saturating_sub(bucket.at_ms)) as f64 / 1000.0;
        bucket.tokens = (bucket.tokens + elapsed * self.per_second).min(self.burst);
        bucket.at_ms = now_ms;
        if bucket.tokens < 1.0 {
            return Err(((1.0 - bucket.tokens) / self.per_second).ceil().max(1.0) as u64);
        }
        bucket.tokens -= 1.0;
        Ok(())
    }
}

/// The relay's three limiters, as the legacy hub had them.
pub struct RelayLimits {
    /// Calls with no valid token, per address: 50/s, burst 100.
    pub anonymous: TokenBuckets,
    /// Calls with a valid token, per address: 100/s, burst 200.
    pub address: TokenBuckets,
    /// Calls per session: 30/s, burst 60.
    pub session: TokenBuckets,
}

impl Default for RelayLimits {
    fn default() -> Self {
        Self::new()
    }
}

impl RelayLimits {
    pub fn new() -> Self {
        Self {
            anonymous: TokenBuckets::new(50.0, 100.0),
            address: TokenBuckets::new(100.0, 200.0),
            session: TokenBuckets::new(30.0, 60.0),
        }
    }
}

/// The first `X-Forwarded-For` hop (nginx's), else `"anonymous"`: behind the
/// proxy every caller without it shares one bucket.
fn caller_address(headers: &HeaderMap) -> String {
    headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|ip| format!("ip:{ip}"))
        .unwrap_or_else(|| "anonymous".to_string())
}

/// The session's token, and the header place it was put in (the gateway's
/// key goes exactly there).
fn token_from(headers: &HeaderMap) -> Option<(String, &'static str)> {
    if let Some(value) = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        && let Some(token) = value.strip_prefix("Bearer ").map(str::trim)
        && !token.is_empty()
    {
        return Some((token.to_string(), "authorization"));
    }
    for place in ["x-api-key", "x-goog-api-key"] {
        if let Some(value) = headers.get(place).and_then(|value| value.to_str().ok())
            && !value.trim().is_empty()
        {
            return Some((value.trim().to_string(), place));
        }
    }
    None
}

/// Whether the token covers `entry` for `agent` (as it names it now, or as
/// it named it when the token was minted).
fn token_allows(token: &RelayTokenRow, entry: &SourceEntry, agent: &str) -> bool {
    let prefix = format!("{agent}:");
    token
        .gateways
        .iter()
        .filter_map(|gateway| gateway.strip_prefix(&prefix))
        .any(|id| entry.source.covers(id, agent))
}

// ---------------------------------------------------------------------------
// Errors and the call record
// ---------------------------------------------------------------------------

/// The Anthropic error shape every refusal speaks.
fn error_response(status: StatusCode, kind: &str, message: &str, reason_code: &str) -> Response {
    Response::builder()
        .status(status)
        .header(HeaderName::from_static("x-berry-relay-reason"), reason_code)
        .header(HeaderName::from_static("cache-control"), "no-cache")
        .body(Body::from(
            json!({
                "type": "error",
                "error": {"type": kind, "message": message, "reasonCode": reason_code}
            })
            .to_string(),
        ))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

fn with_retry_after(response: Response, seconds: u64) -> Response {
    let (mut parts, body) = response.into_parts();
    if let Ok(value) = seconds.to_string().parse() {
        parts
            .headers
            .insert(HeaderName::from_static("retry-after"), value);
    }
    Response::from_parts(parts, body)
}

/// A call's record, written once when the call is over — however it ends.
struct CallRecord {
    store: berry_store::Store,
    row: ModelCallAuditRow,
    started: Instant,
    bytes_in: Arc<AtomicI64>,
    bytes_out: Arc<AtomicI64>,
    written: Mutex<bool>,
}

impl CallRecord {
    fn new(
        state: &AppState,
        token: Option<&RelayTokenRow>,
        gateway: &str,
        model: Option<String>,
    ) -> Self {
        let now = crate::state::now_ms();
        let bytes_in = Arc::new(AtomicI64::new(0));
        let bytes_out = Arc::new(AtomicI64::new(0));
        Self {
            store: state.store.clone(),
            row: ModelCallAuditRow {
                at: now,
                session_id: token.map(|token| token.session_id.clone()),
                caller: token.map(|token| token.machine_id.clone()),
                provider: Some("hub".to_string()),
                gateway: gateway.to_string(),
                model,
                outcome: String::new(),
                reason: None,
                reason_code: String::new(),
                status: None,
                bytes_in: 0,
                bytes_out: 0,
                ms: 0,
            },
            started: Instant::now(),
            bytes_in,
            bytes_out,
            written: Mutex::new(false),
        }
    }

    fn finish(&self, outcome: &'static str, reason: Option<String>, reason_code: Option<String>) {
        let already = {
            let mut written = self
                .written
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::replace(&mut *written, true)
        };
        if already {
            return;
        }
        let mut row = self.row.clone();
        row.outcome = outcome.to_string();
        row.reason = reason.or_else(|| row.reason.take());
        if let Some(code) = reason_code {
            row.reason_code = code;
        }
        row.bytes_in = self.bytes_in.load(Ordering::Relaxed);
        row.bytes_out = self.bytes_out.load(Ordering::Relaxed);
        row.ms = self.started.elapsed().as_millis() as i64;
        let store = self.store.clone();
        tokio::spawn(async move {
            if let Err(err) = store.insert_model_call(&row).await {
                tracing::warn!(error = %err, "failed to record a model call");
            }
        });
    }
}

impl Drop for CallRecord {
    fn drop(&mut self) {
        // Still open: the caller went away (or the hub dropped the call).
        self.finish(
            "cancelled",
            Some("the caller went away before the answer was over".to_string()),
            Some("client-cancelled".to_string()),
        );
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Read the request body whole (it is forwarded as it came), up to the limit.
async fn read_body(body: Body, bytes_in: Arc<AtomicI64>) -> Result<Vec<u8>, Response> {
    use futures_util::StreamExt;
    let mut stream = body.into_data_stream();
    let mut out = Vec::new();
    loop {
        match stream.next().await {
            None => return Ok(out),
            Some(Err(err)) => {
                return Err(error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_request_error",
                    &format!("the request body could not be read: {err}"),
                    "bad-request",
                ));
            }
            Some(Ok(data)) => {
                if out.len() + data.len() > MAX_BODY_BYTES {
                    return Err(error_response(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "request_too_large",
                        &format!("the request body is over {MAX_BODY_BYTES} bytes"),
                        "body-too-large",
                    ));
                }
                bytes_in.fetch_add(data.len() as i64, Ordering::Relaxed);
                out.extend_from_slice(&data);
            }
        }
    }
}

/// The model a JSON request body names (best effort).
fn model_of_body(body: &[u8], content_type: Option<&str>) -> Option<String> {
    if !content_type.is_none_or(|value| value.contains("json")) || body.len() > 4 * 1024 * 1024 {
        return None;
    }
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    value
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

/// The model a Google-style path names: `models/<model>:generateContent`.
fn model_of_path(protocol: &str, tail: &str) -> Option<String> {
    if protocol != "google-generative-ai" {
        return None;
    }
    tail.strip_prefix("models/")?
        .split(':')
        .next()
        .map(str::to_string)
}

fn header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/// `GET|POST|… /api/v1/relay/{agent}/{gateway}/{tail}`.
#[allow(clippy::too_many_lines)]
pub async fn relay(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    Path((agent, gateway, tail)): Path<(String, String, String)>,
    body: Body,
) -> Response {
    let now = crate::state::now_ms();
    let address = caller_address(&headers);
    // A browser never calls a gateway: an `Origin` says this is one (or a
    // rebinding attack).
    if headers.contains_key("origin") {
        return error_response(
            StatusCode::FORBIDDEN,
            "permission_error",
            "model calls come from agents, not from browsers",
            "origin-refused",
        );
    }
    if agent != "claude" && agent != "dsh" {
        return error_response(
            StatusCode::NOT_FOUND,
            "not_found_error",
            "no such relay",
            "unknown-agent",
        );
    }
    let query = uri
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    let Some((token, token_place)) = token_from(&headers) else {
        // Counted, never rowed.
        if let Err(retry) = state.relay_limits.anonymous.check_at(&address, now) {
            return with_retry_after(
                error_response(
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate_limit_error",
                    "too many calls from this address",
                    "rate-limit-anonymous",
                ),
                retry,
            );
        }
        return error_response(
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "no token was given",
            "no-token",
        );
    };
    let Some(token_row) = state.model_catalog.relay_token(&token).await else {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "the token is not one of a live session",
            "token-unknown",
        );
    };
    let mut record = CallRecord::new(
        &state,
        Some(&token_row),
        &format!("{agent}:{gateway}"),
        None,
    );
    if let Err(retry) = state.relay_limits.address.check_at(&address, now) {
        record.finish(
            "refused",
            Some("too many calls from this address".to_string()),
            Some("rate-limit-address".to_string()),
        );
        return with_retry_after(
            error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "too many calls from this address",
                "rate-limit-address",
            ),
            retry,
        );
    }
    if let Err(retry) = state
        .relay_limits
        .session
        .check_at(&token_row.session_id, now)
    {
        record.finish(
            "refused",
            Some("too many calls from this session".to_string()),
            Some("rate-limit-session".to_string()),
        );
        return with_retry_after(
            error_response(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "too many calls from this session",
                "rate-limit-session",
            ),
            retry,
        );
    }
    let body_bytes = match read_body(body, record.bytes_in.clone()).await {
        Ok(body) => body,
        Err(response) => {
            record.finish(
                "refused",
                Some("the request body is too large or unreadable".to_string()),
                Some("body-too-large".to_string()),
            );
            return response;
        }
    };
    let content_type = header_value(&headers, "content-type");
    let model_header = header_value(&headers, "x-berry-relay-model");

    let snap = state.model_catalog.snapshot().await;
    let entry: &SourceEntry = if gateway == FIXED_ROUTE {
        if agent != "dsh" {
            record.finish(
                "refused",
                Some("no such gateway".to_string()),
                Some("gateway-unknown".to_string()),
            );
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found_error",
                "no such gateway",
                "gateway-unknown",
            );
        }
        // The request's model decides which gateway: the first of the
        // token's, in catalog order, that lists it.
        let Some(model) = model_header
            .clone()
            .or_else(|| model_of_body(&body_bytes, content_type.as_deref()))
        else {
            record.finish(
                "refused",
                Some("the request names no model".to_string()),
                Some("model-unknown".to_string()),
            );
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found_error",
                "the request names no model",
                "model-unknown",
            );
        };
        let found = snap.sources.iter().find(|entry| {
            entry.source.dsh.is_some()
                && token_allows(&token_row, entry, "dsh")
                && snap.models.iter().any(|row| {
                    row.source_id == entry.source.id
                        && row.model == model
                        && row.agents.iter().any(|agent| agent == "dsh")
                })
        });
        let Some(entry) = found else {
            record.finish(
                "refused",
                Some(format!(
                    "no gateway of this session lists the model {model}"
                )),
                Some("model-unknown".to_string()),
            );
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found_error",
                "no gateway of this session lists that model",
                "model-unknown",
            );
        };
        record.row.model = Some(model);
        entry
    } else {
        // The gateway as the request names it: itself, or the one it was
        // merged into.
        let found = snap
            .sources
            .iter()
            .find(|entry| entry.source.covers(&gateway, &agent) && entry.source.serves(&agent));
        let Some(entry) = found else {
            record.finish(
                "refused",
                Some("no such gateway".to_string()),
                Some("gateway-unknown".to_string()),
            );
            return error_response(
                StatusCode::NOT_FOUND,
                "not_found_error",
                "no such gateway",
                "gateway-unknown",
            );
        };
        if !token_allows(&token_row, entry, &agent) {
            record.finish(
                "refused",
                Some("the session's token is not for this gateway".to_string()),
                Some("gateway-not-given".to_string()),
            );
            return error_response(
                StatusCode::FORBIDDEN,
                "permission_error",
                "the session's token is not for this gateway",
                "gateway-not-given",
            );
        }
        if record.row.model.is_none() {
            record.row.model = model_header
                .or_else(|| model_of_body(&body_bytes, content_type.as_deref()))
                .or_else(|| model_of_path(protocol_of(&agent, entry), &tail));
        }
        entry
    };
    let protocol = protocol_of(&agent, entry);
    // dsh's Anthropic route is spelled without its `/v1` (the incoming path
    // already has it); everything else is the address as catalogued.
    let base = if agent == "dsh" {
        dsh_route_address(&entry.source.base_url, Some(protocol))
    } else {
        entry
            .source
            .base_url
            .trim()
            .trim_end_matches('/')
            .to_string()
    };
    let url = format!("{base}/{tail}{query}");
    if reqwest::Url::parse(&url).is_err() {
        record.finish(
            "error",
            Some("the gateway's address is not a URL".to_string()),
            Some("gateway-address".to_string()),
        );
        return error_response(
            StatusCode::BAD_GATEWAY,
            "api_error",
            "the gateway's address is not a URL",
            "gateway-address",
        );
    }
    let Some(key) = state.model_catalog.open_key(&snap, &entry.source.id) else {
        record.finish(
            "error",
            Some("the hub holds no key for this gateway".to_string()),
            Some("gateway-no-key".to_string()),
        );
        return error_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "api_error",
            "the hub holds no key for this gateway",
            "gateway-no-key",
        );
    };
    let key = String::from_utf8_lossy(&key).to_string();

    // The request as it came, minus what the hop itself owns, with the key
    // exactly where the token was.
    let mut request = state.relay_http.request(method, &url);
    for (name, value) in headers.iter() {
        let name = name.as_str();
        if HOP_BY_HOP.contains(&name)
            || TOKEN_PLACES.contains(&name)
            || name.starts_with(PRIVATE_PREFIX)
        {
            continue;
        }
        request = request.header(name, value);
    }
    request = match token_place {
        "authorization" => request.header("authorization", format!("Bearer {key}")),
        place => request.header(place, key.as_str()),
    };
    let upstream = tokio::time::timeout(FIRST_BYTE_TIMEOUT, request.body(body_bytes).send()).await;
    let upstream = match upstream {
        Ok(Ok(response)) => response,
        Ok(Err(err)) => {
            let code = if err.is_timeout() {
                "gateway-first-byte-timeout"
            } else {
                "gateway-unreachable"
            };
            record.finish(
                "error",
                Some(format!("the gateway could not be reached: {err}")),
                Some(code.to_string()),
            );
            return error_response(
                StatusCode::BAD_GATEWAY,
                "api_error",
                "the gateway could not be reached",
                code,
            );
        }
        Err(_) => {
            record.finish(
                "error",
                Some("the gateway did not answer in time".to_string()),
                Some("gateway-first-byte-timeout".to_string()),
            );
            return error_response(
                StatusCode::GATEWAY_TIMEOUT,
                "api_error",
                "the gateway did not answer in time",
                "gateway-first-byte-timeout",
            );
        }
    };

    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    record.row.status = Some(status.as_u16() as i64);
    let mut response_headers = HeaderMap::new();
    let upstream_headers = upstream.headers().clone();
    for (name, value) in upstream_headers {
        let name = name.expect("a header that came by name");
        if NOT_FORWARDED_BACK.contains(&name.as_str()) || name.as_str().starts_with(PRIVATE_PREFIX)
        {
            continue;
        }
        response_headers.insert(name, value);
    }
    response_headers.insert("cache-control", "no-cache".parse().unwrap());
    response_headers.insert("x-accel-buffering", "no".parse().unwrap());

    let stream =
        futures_util::stream::unfold((upstream, record), |(mut upstream, record)| async move {
            if record.started.elapsed() > MAX_CALL {
                record.finish(
                    "error",
                    Some("the call ran past the hub's time limit".to_string()),
                    Some("hub-time-limit".to_string()),
                );
                return Some((
                    Err(std::io::Error::other(
                        "the call ran past the hub's time limit",
                    )),
                    (upstream, record),
                ));
            }
            match tokio::time::timeout(STREAM_IDLE_TIMEOUT, upstream.chunk()).await {
                Ok(Ok(Some(bytes))) => {
                    record
                        .bytes_out
                        .fetch_add(bytes.len() as i64, Ordering::Relaxed);
                    Some((Ok(bytes), (upstream, record)))
                }
                Ok(Ok(None)) => {
                    let status = record.row.status.unwrap_or(0);
                    if (400..600).contains(&status) {
                        record.finish(
                            "error",
                            Some(format!("the gateway answered {status}")),
                            Some(format!("gateway-{status}")),
                        );
                    } else {
                        record.finish("ok", None, Some("ok".to_string()));
                    }
                    None
                }
                Ok(Err(err)) => {
                    record.finish(
                        "error",
                        Some(format!("the gateway's stream broke: {err}")),
                        Some("gateway-stream-failed".to_string()),
                    );
                    Some((
                        Err(std::io::Error::other("the gateway's stream broke")),
                        (upstream, record),
                    ))
                }
                Err(_) => {
                    record.finish(
                        "error",
                        Some("the gateway's stream went silent".to_string()),
                        Some("gateway-stream-idle-timeout".to_string()),
                    );
                    Some((
                        Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "the gateway's stream went silent",
                        )),
                        (upstream, record),
                    ))
                }
            }
        });
    let mut response = Response::builder()
        .status(status)
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    *response.headers_mut() = response_headers;
    response
}

fn protocol_of<'a>(agent: &str, entry: &'a SourceEntry) -> &'a str {
    if agent == "dsh" {
        entry.source.dsh_protocol()
    } else {
        berry_protocol::DSH_DEFAULT_PROTOCOL
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn buckets_refill_and_burst() {
        let buckets = TokenBuckets::new(10.0, 20.0);
        for _ in 0..20 {
            assert!(buckets.check_at("k", 1_000).is_ok());
        }
        assert_eq!(buckets.check_at("k", 1_000), Err(1));
        // One second refills ten.
        for _ in 0..10 {
            assert!(buckets.check_at("k", 2_000).is_ok());
        }
        assert!(buckets.check_at("k", 2_000).is_err());
        // Other keys are apart.
        assert!(buckets.check_at("other", 2_000).is_ok());
    }

    #[test]
    fn tokens_are_read_from_the_three_places() {
        let mut headers = HeaderMap::new();
        assert!(token_from(&headers).is_none());
        headers.insert("authorization", "Bearer  abc  ".parse().unwrap());
        assert_eq!(
            token_from(&headers),
            Some(("abc".to_string(), "authorization"))
        );
        headers.remove("authorization");
        headers.insert("x-goog-api-key", "g".parse().unwrap());
        assert_eq!(
            token_from(&headers),
            Some(("g".to_string(), "x-goog-api-key"))
        );
        headers.remove("x-goog-api-key");
        headers.insert("x-api-key", " ".parse().unwrap());
        assert!(token_from(&headers).is_none());
    }

    #[test]
    fn models_are_read_from_body_and_path() {
        assert_eq!(
            model_of_body(br#"{"model":"glm-5.4"}"#, Some("application/json")),
            Some("glm-5.4".to_string())
        );
        assert_eq!(
            model_of_body(br#"{"model":"glm-5.4"}"#, Some("text/plain")),
            None
        );
        assert_eq!(model_of_body(b"not json", None), None);
        assert_eq!(
            model_of_path(
                "google-generative-ai",
                "models/gemini-4:streamGenerateContent?alt=sse"
            ),
            Some("gemini-4".to_string())
        );
        assert_eq!(model_of_path("anthropic-messages", "v1/messages"), None);
    }

    #[test]
    fn the_caller_address_is_the_forwarded_hop_or_anonymous() {
        let mut headers = HeaderMap::new();
        assert_eq!(caller_address(&headers), "anonymous");
        headers.insert("x-forwarded-for", "203.0.113.5, 10.0.0.1".parse().unwrap());
        assert_eq!(caller_address(&headers), "ip:203.0.113.5");
    }
}
