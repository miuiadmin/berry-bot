//! Global HTTP guard middleware: per-caller rate limiting (M-08) and the
//! optional `Origin` allow-list (L-15).
//!
//! The limiter is a fixed-window counter keyed by the caller:
//! - a bearer token (from `Authorization: Bearer` or a `?token=` query
//!   parameter) uses `tok:<sha256(token)[..16]>`;
//! - a request without a token falls back to the first `X-Forwarded-For` hop
//!   when present, otherwise the shared `"anonymous"` bucket.
//!
//! Two limits apply per caller: `per_min` requests per rolling 60-second
//! window, plus an optional `burst` cap per 1-second window. `/health` is
//! always exempt (both from rate limiting and from the Origin check).

use std::collections::HashMap;
use std::sync::Mutex;

use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header::ORIGIN};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use std::time::Instant;

use crate::auth::{bearer_from_headers, sha256_hex};
use crate::error::ApiError;
use crate::state::{AppState, now_ms};

/// Length of the per-minute rate-limit window in milliseconds.
pub const RATE_WINDOW_MS: i64 = 60_000;
/// Length of the burst (per-second) sub-window in milliseconds.
pub const BURST_WINDOW_MS: i64 = 1_000;
/// Prune expired buckets lazily once the map grows past this many entries.
const BUCKET_PRUNE_THRESHOLD: usize = 4096;

#[derive(Debug, Clone, Copy)]
struct Bucket {
    window_start_ms: i64,
    window_count: u64,
    second_start_ms: i64,
    second_count: u64,
}

/// Fixed-window HTTP rate limiter (per-minute budget + optional per-second
/// burst cap) with lazy bucket pruning so memory stays bounded.
#[derive(Debug)]
pub struct HttpRateLimiter {
    per_min: u64,
    burst: u64,
    buckets: Mutex<HashMap<String, Bucket>>,
}

impl HttpRateLimiter {
    pub fn new(per_min: u64, burst: u64) -> Self {
        Self {
            per_min,
            burst,
            buckets: Mutex::new(HashMap::new()),
        }
    }

    /// `true` when `per_min == 0` and the limiter is a no-op.
    pub fn disabled(&self) -> bool {
        self.per_min == 0
    }

    /// Count one request for `key` at the current clock. `Err(seconds)` carries
    /// the `Retry-After` value when the caller is over budget.
    pub fn check(&self, key: &str) -> Result<(), u64> {
        self.check_at(key, now_ms())
    }

    /// Deterministic-clock variant of [`HttpRateLimiter::check`] (tests).
    pub fn check_at(&self, key: &str, now: i64) -> Result<(), u64> {
        if self.per_min == 0 {
            return Ok(());
        }
        let mut buckets = self
            .buckets
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if buckets.len() > BUCKET_PRUNE_THRESHOLD {
            buckets.retain(|_, bucket| now.saturating_sub(bucket.window_start_ms) < RATE_WINDOW_MS);
        }
        let bucket = buckets.entry(key.to_string()).or_insert(Bucket {
            window_start_ms: now,
            window_count: 0,
            second_start_ms: now,
            second_count: 0,
        });
        if now.saturating_sub(bucket.window_start_ms) >= RATE_WINDOW_MS {
            bucket.window_start_ms = now;
            bucket.window_count = 0;
            bucket.second_start_ms = now;
            bucket.second_count = 0;
        }
        if now.saturating_sub(bucket.second_start_ms) >= BURST_WINDOW_MS {
            bucket.second_start_ms = now;
            bucket.second_count = 0;
        }
        if bucket.window_count >= self.per_min {
            let elapsed = now.saturating_sub(bucket.window_start_ms).max(0);
            let remaining_ms = (RATE_WINDOW_MS - elapsed).max(1) as u64;
            return Err(remaining_ms.div_ceil(1000).max(1));
        }
        if self.burst > 0 && bucket.second_count >= self.burst {
            return Err(1);
        }
        bucket.window_count += 1;
        bucket.second_count += 1;
        Ok(())
    }
}

fn query_token(uri: &Uri) -> Option<String> {
    let query = uri.query()?;
    for pair in query.split('&') {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if name == "token" {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// L-09 per-category route classes so read polling never starves interactive
/// write mutations and file uploads stay isolated in their own bucket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteClass {
    Read,
    Write,
    Upload,
}

impl RouteClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Upload => "upload",
        }
    }
}

/// Classify a request into its independent rate-limit bucket class (L-09).
pub fn route_class(method: &Method, path: &str) -> RouteClass {
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return RouteClass::Read;
    }
    if path.starts_with("/api/v1/files") {
        return RouteClass::Upload;
    }
    RouteClass::Write
}

/// `BERRY_ALLOW_QUERY_TOKEN` compatibility window (`2.2-W0-02`):
/// `allow` keeps the legacy query token, `warn` (default) accepts it while
/// counting/logging each use, and `deny` refuses query-token auth outright
/// (Bearer header and 30s stream tickets remain accepted).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryTokenPolicy {
    Allow,
    Warn,
    Deny,
}

impl QueryTokenPolicy {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("allow") | Some("0") | Some("off") => Self::Allow,
            Some("deny") | Some("reject") => Self::Deny,
            _ => Self::Warn,
        }
    }
}

static QUERY_TOKEN_WARNINGS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static QUERY_TOKEN_DENIALS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn query_token_policy() -> QueryTokenPolicy {
    let raw = std::env::var("BERRY_ALLOW_QUERY_TOKEN").ok();
    QueryTokenPolicy::parse(raw.as_deref())
}

/// Enforce the query-token compatibility window for one surface. Returns Ok
/// when the request may authenticate from `?token=`, or 401 when policy is
/// `deny`. `warn` counts/logs and accepts.
pub fn enforce_query_token(surface: &'static str) -> Result<(), ApiError> {
    match query_token_policy() {
        QueryTokenPolicy::Allow => Ok(()),
        QueryTokenPolicy::Deny => {
            QUERY_TOKEN_DENIALS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            Err(ApiError::unauthorized(
                "query token authentication is disabled; use Authorization: Bearer or a stream ticket",
            ))
        }
        QueryTokenPolicy::Warn => {
            QUERY_TOKEN_WARNINGS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            tracing::warn!(
                surface,
                "deprecated ?token= authentication accepted under BERRY_ALLOW_QUERY_TOKEN=warn"
            );
            Ok(())
        }
    }
}

pub fn query_token_warnings_total() -> u64 {
    QUERY_TOKEN_WARNINGS.load(std::sync::atomic::Ordering::Relaxed)
}

pub fn query_token_denials_total() -> u64 {
    QUERY_TOKEN_DENIALS.load(std::sync::atomic::Ordering::Relaxed)
}

/// Derive the rate-limit bucket key for a request (see module docs).
pub fn caller_key(headers: &HeaderMap, uri: &Uri) -> String {
    if let Some(token) = bearer_from_headers(headers).or_else(|| query_token(uri)) {
        let hash = sha256_hex(&token);
        return format!("tok:{}", &hash[..16]);
    }
    if let Some(ip) = headers
        .get("x-forwarded-for")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(',').next())
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return format!("ip:{ip}");
    }
    "anonymous".to_string()
}

/// Case-insensitive, trailing-slash-insensitive `Origin` comparison.
pub fn origin_allowed(allowed: &[String], origin: &str) -> bool {
    let normalized = origin.trim().trim_end_matches('/').to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    allowed.iter().any(|candidate| {
        candidate
            .trim()
            .trim_end_matches('/')
            .eq_ignore_ascii_case(&normalized)
    })
}

/// Normalize a request path to a bounded-cardinality route template for
/// Prometheus labels: numeric / long opaque identifiers become `:id`.
pub fn route_template(path: &str) -> String {
    let mut out = String::with_capacity(path.len().min(160));
    for (segments, segment) in path
        .split('/')
        .filter(|segment| !segment.is_empty())
        .enumerate()
    {
        if segments >= 12 {
            out.push_str("/…");
            break;
        }
        out.push('/');
        let opaque = segment
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
            && (segment.len() >= 16
                || segment.chars().all(|c| c.is_ascii_digit())
                || (segment.starts_with("sess_") && segment.len() > 5)
                || segment.rsplit_once('_').is_some_and(|(_, suffix)| {
                    suffix.len() >= 4 && suffix.chars().all(|c| c.is_ascii_hexdigit())
                }));
        if opaque {
            out.push_str(":id");
        } else {
            out.push_str(&segment.chars().take(64).collect::<String>());
        }
    }
    if out.is_empty() { "/".to_string() } else { out }
}

/// Router guard: Origin allow-list check (when `BERRY_ALLOWED_ORIGINS` is
/// set) followed by the global per-caller rate limit. `/health` is exempt.
pub async fn guard_middleware(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let started = Instant::now();
    let method = request.method().as_str().to_string();
    let route = route_template(request.uri().path());
    let mut response = if request.uri().path() == "/health" {
        next.run(request).await
    } else {
        guard_request(&state, request, next).await
    };
    let elapsed = started.elapsed();
    let elapsed_ms = elapsed.as_secs_f64() * 1000.0;
    state.http_metrics.observe(
        &method,
        &route,
        response.status().as_u16(),
        elapsed.as_secs_f64(),
    );
    // The hub's own processing time, so a browser request's duration can be
    // split into hub work and the network/proxy/queue in front of it.
    if let Ok(value) = HeaderValue::from_str(&format!("app;dur={elapsed_ms:.1}")) {
        response.headers_mut().insert("server-timing", value);
    }
    // Berry 2.1 `2.1-W1-06` (`WB-P15`): expose authoritative Hub clock on
    // every HTTP response so clients can compute skew-free liveness/countdowns.
    if let Ok(ts) = HeaderValue::from_str(&now_ms().to_string()) {
        response.headers_mut().insert("x-berry-server-time", ts);
    }
    response
}

async fn guard_request(state: &AppState, request: Request, next: Next) -> Response {
    if !state.config.allowed_origins.is_empty()
        && let Some(origin) = request.headers().get(ORIGIN)
    {
        let ok = origin
            .to_str()
            .map(|value| origin_allowed(&state.config.allowed_origins, value))
            .unwrap_or(false);
        if !ok {
            let response = ApiError::forbidden(
                "origin_not_allowed",
                "request Origin is not in the allowed origins list",
            )
            .into_response();
            return response;
        }
    }

    // The model relay brings its own limits (per session, per address and
    // for callers without a token); an agent's calls are not page requests.
    if !state.http_rate_limit.disabled() && !request.uri().path().starts_with("/api/v1/relay/") {
        let class = route_class(request.method(), request.uri().path());
        let key = format!(
            "{}:{}",
            class.as_str(),
            caller_key(request.headers(), request.uri())
        );
        if let Err(retry_after) = state.http_rate_limit.check(&key) {
            let response = ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_requests",
                "rate limit exceeded; try again later",
            )
            .with_retry_after(retry_after)
            .into_response();
            return response;
        }
    }

    next.run(request).await
}

/// L-11: maximum serialized size of a client permission/question answer payload.
pub const MAX_ANSWER_PAYLOAD_BYTES: usize = 64 * 1024;

/// L-11: reject oversized answer payloads before forwarding to a runner.
pub fn validate_answer_payload_size(
    value: Option<&serde_json::Value>,
) -> Result<(), crate::error::ApiError> {
    if let Some(v) = value
        && let Ok(bytes) = serde_json::to_vec(v)
        && bytes.len() > MAX_ANSWER_PAYLOAD_BYTES
    {
        return Err(crate::error::ApiError::payload_too_large(
            "answer_payload_too_large",
            format!(
                "answer payload exceeds maximum size of {} bytes",
                MAX_ANSWER_PAYLOAD_BYTES
            ),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rate_limiter_fixed_window_and_burst() {
        let limiter = HttpRateLimiter::new(3, 100);
        let t0 = 1_000_000;
        assert!(limiter.check_at("k", t0).is_ok());
        assert!(limiter.check_at("k", t0 + 10).is_ok());
        assert!(limiter.check_at("k", t0 + 20).is_ok());
        let retry = limiter
            .check_at("k", t0 + 30)
            .expect_err("4th request in the minute window must be limited");
        assert_eq!(retry, 60);
        assert!(limiter.check_at("other", t0 + 30).is_ok());
        // Window resets after 60s.
        assert!(limiter.check_at("k", t0 + RATE_WINDOW_MS).is_ok());
        // Burst cap is a 1s sub-window on top of the minute budget.
        let bursty = HttpRateLimiter::new(100, 2);
        assert!(bursty.check_at("b", t0).is_ok());
        assert!(bursty.check_at("b", t0 + 1).is_ok());
        let retry = bursty
            .check_at("b", t0 + 2)
            .expect_err("third request in the same second exceeds burst");
        assert_eq!(retry, 1);
        assert!(bursty.check_at("b", t0 + BURST_WINDOW_MS).is_ok());
        // per_min == 0 disables the limiter entirely.
        let disabled = HttpRateLimiter::new(0, 0);
        assert!(disabled.disabled());
        for _ in 0..10 {
            assert!(disabled.check_at("x", t0).is_ok());
        }
    }

    #[test]
    fn origin_matching_is_case_and_slash_insensitive() {
        let allowed = vec!["https://app.example.com".to_string()];
        assert!(origin_allowed(&allowed, "https://app.example.com"));
        assert!(origin_allowed(&allowed, "HTTPS://APP.EXAMPLE.COM/"));
        assert!(!origin_allowed(&allowed, "https://evil.example.com"));
        assert!(!origin_allowed(&allowed, ""));
        assert!(!origin_allowed(&[], "https://app.example.com"));
    }

    #[test]
    fn caller_key_hashes_bearer_tokens_and_falls_back_without_one() {
        let mut headers = HeaderMap::new();
        let uri: Uri = "/api/v1/sessions".parse().unwrap();

        headers.insert("authorization", "Bearer client-secret".parse().unwrap());
        let client_key = caller_key(&headers, &uri);
        assert!(client_key.starts_with("tok:"), "{client_key}");

        headers.insert("authorization", "Bearer runner-secret".parse().unwrap());
        let runner_key = caller_key(&headers, &uri);
        assert_ne!(
            client_key, runner_key,
            "different tokens get separate buckets"
        );

        let user_token = "a".repeat(64);
        headers.insert(
            "authorization",
            format!("Bearer {user_token}").parse().unwrap(),
        );
        let user_key = caller_key(&headers, &uri);
        assert_ne!(user_key, client_key);
        assert_ne!(user_key, runner_key);

        // No token: first X-Forwarded-For hop, else anonymous.
        let mut no_headers = HeaderMap::new();
        assert_eq!(caller_key(&no_headers, &uri), "anonymous");
        no_headers.insert("x-forwarded-for", "203.0.113.5, 10.0.0.1".parse().unwrap());
        assert_eq!(caller_key(&no_headers, &uri), "ip:203.0.113.5");

        // Query token works for SSE/WS upgrades and wins over XFF.
        let ws_uri: Uri = format!("/ws/v1/client?token={user_token}").parse().unwrap();
        let query_key = caller_key(&no_headers, &ws_uri);
        assert_eq!(query_key, user_key);
    }

    #[test]
    fn answer_payload_size_guard_rejects_oversized_json() {
        assert!(validate_answer_payload_size(None).is_ok());
        assert!(validate_answer_payload_size(Some(&serde_json::json!({"ok": true}))).is_ok());
        let big = serde_json::json!({ "text": "x".repeat(MAX_ANSWER_PAYLOAD_BYTES + 64) });
        let err = validate_answer_payload_size(Some(&big)).unwrap_err();
        assert_eq!(err.code, "answer_payload_too_large");
    }

    #[test]
    fn route_class_isolates_read_write_and_upload_buckets() {
        assert_eq!(
            route_class(&Method::GET, "/api/v1/sessions"),
            RouteClass::Read
        );
        assert_eq!(
            route_class(&Method::HEAD, "/api/v1/files/f1"),
            RouteClass::Read
        );
        assert_eq!(
            route_class(&Method::POST, "/api/v1/sessions/s1/prompt"),
            RouteClass::Write
        );
        assert_eq!(
            route_class(&Method::POST, "/api/v1/files/uploads"),
            RouteClass::Upload
        );
        assert_eq!(
            route_class(&Method::PUT, "/api/v1/files/uploads/u1/0"),
            RouteClass::Upload
        );

        let limiter = HttpRateLimiter::new(2, 10);
        let t0 = 1_000_000;
        assert!(limiter.check_at("read:tok:abc", t0).is_ok());
        assert!(limiter.check_at("read:tok:abc", t0 + 1).is_ok());
        assert!(limiter.check_at("read:tok:abc", t0 + 2).is_err());
        // Exhausting the read bucket must not starve writes or uploads.
        assert!(limiter.check_at("write:tok:abc", t0 + 2).is_ok());
        assert!(limiter.check_at("upload:tok:abc", t0 + 2).is_ok());
    }

    #[test]
    fn route_template_collapses_ids_and_keeps_static_segments() {
        assert_eq!(
            route_template("/api/v1/sessions/sess_18f5e6bb21583d48_1d19_1d/timeline"),
            "/api/v1/sessions/:id/timeline"
        );
        assert_eq!(
            route_template("/api/v1/sessions/928e2600-1234-5678-9abc-def012345678/snapshot"),
            "/api/v1/sessions/:id/snapshot"
        );
        assert_eq!(
            route_template("/api/v1/relay/claude/src_8a1cdb8b/v1/messages"),
            "/api/v1/relay/claude/:id/v1/messages"
        );
        assert_eq!(route_template("/ws/v1/client"), "/ws/v1/client");
        assert_eq!(
            route_template("/api/v1/sessions/read_state"),
            "/api/v1/sessions/read_state"
        );
        assert_eq!(route_template("/"), "/");
        // Long opaque ids and arbitrary dynamic routes normalize to one shape.
        assert_eq!(
            route_template("/api/v1/sessions/sess_abcdef0123456789/timeline"),
            "/api/v1/sessions/:id/timeline"
        );
        assert_eq!(
            route_template("/api/v1/models/openrouter/anthropic/claude-3-5-sonnet-20241022"),
            "/api/v1/models/openrouter/anthropic/:id"
        );
        // Overlong paths are capped instead of creating unbounded label values.
        let long = format!("/{}", vec!["segment"; 30].join("/"));
        assert!(
            route_template(&long).ends_with("/…"),
            "{}",
            route_template(&long)
        );
    }
}

#[cfg(test)]
mod query_token_policy_tests {
    use super::QueryTokenPolicy;

    #[test]
    fn policy_defaults_to_warn_and_parses_allow_deny() {
        assert_eq!(QueryTokenPolicy::parse(None), QueryTokenPolicy::Warn);
        assert_eq!(
            QueryTokenPolicy::parse(Some("  DENY ")),
            QueryTokenPolicy::Deny
        );
        assert_eq!(
            QueryTokenPolicy::parse(Some("allow")),
            QueryTokenPolicy::Allow
        );
        assert_eq!(
            QueryTokenPolicy::parse(Some("warn")),
            QueryTokenPolicy::Warn
        );
    }
}
