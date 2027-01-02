//! Extracted from relay.rs (Berry 2.2 W3-05): relay limits, tokens and error helpers.

use super::*;

/// How long the gateway may take to answer at all before the call is failed
/// (default 60 s, `BERRY_RELAY_FIRST_BYTE_TIMEOUT_MS`; 5 s..30 min).
pub(super) fn first_byte_timeout(state: &AppState) -> Duration {
    Duration::from_millis(state.config.relay_first_byte_timeout_ms)
}

/// How long a started stream may stay silent (default 300 s,
/// `BERRY_RELAY_STREAM_IDLE_TIMEOUT_MS`).
pub(super) fn stream_idle_timeout(state: &AppState) -> Duration {
    Duration::from_millis(state.config.relay_stream_idle_timeout_ms)
}

/// How long an already-started stream may outlive the hub's stop signal
/// (`BERRY_RELAY_DRAIN_MS`; 0 = end at once).
pub(super) fn drain_window(state: &AppState) -> Duration {
    Duration::from_millis(state.config.relay_drain_ms)
}
/// Longest call overall.
pub const MAX_CALL: Duration = Duration::from_secs(1800);
/// The gateway id of dsh's pointed fixed route: the request's model decides.
pub const FIXED_ROUTE: &str = "fixed";
/// The largest body a machine is asked to carry: it travels in one frame,
/// and a runner socket takes 8 MiB of a message. A larger body is only ever
/// sent by the hub itself.
pub const MAX_VIA_BODY_BYTES: usize = 6 * 1024 * 1024;
/// What the hub holds of one machine-made answer for its caller before it
/// asks the machine to stop reading the gateway — the gateway then waits in
/// turn. A machine sits next to its gateway and reads faster than a caller
/// far away takes, and a burst must not cost the caller its call.
pub const VIA_PAUSE_BYTES: usize = 8 * 1024 * 1024;
/// What the hub holds of it when the machine is asked to read again.
pub const VIA_RESUME_BYTES: usize = 2 * 1024 * 1024;
/// The most the hub ever holds of one answer: past it the caller reads
/// nothing, and the call is dropped — the only way a machine of a build
/// that cannot be asked to hold off is stopped.
pub const VIA_MAX_BYTES: usize = 32 * 1024 * 1024;
/// How long the hub holds what it knows of a gateway's reach (a call that
/// could not connect, or its own last try): longer than it takes to try
/// again, so what it holds never lapses between tries.
pub const UNREACHABLE_FOR_MS: i64 = 10 * 60 * 1000;
/// How often the hub tries each of its gateways itself.
pub(super) const HUB_REACH_EVERY: Duration = Duration::from_secs(5 * 60);
/// How long connecting to a gateway may take before the hub holds that it
/// cannot reach it. A gateway on a machine's own network is a black hole
/// for the hub: no refusal, just no answer.
pub(super) const REACH_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the hub waits for anything at all back once connected.
pub(super) const REACH_ANSWER_TIMEOUT: Duration = Duration::from_secs(12);

pub(super) const HOP_BY_HOP: &[&str] = &[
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
pub(super) const TOKEN_PLACES: &[&str] = &["authorization", "x-api-key", "x-goog-api-key"];
pub(super) const NOT_FORWARDED_BACK: &[&str] = &[
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "content-length",
    "content-encoding",
];
pub(super) const PRIVATE_PREFIX: &str = "x-berry-";
/// At most this many keys are limited before the table is cleared whole.
pub(super) const MAX_LIMITED_KEYS: usize = 10_000;

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

pub(super) struct Bucket {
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
pub(super) fn caller_address(headers: &HeaderMap) -> String {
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
pub(super) fn token_from(headers: &HeaderMap) -> Option<(String, &'static str)> {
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
pub(super) fn token_allows(token: &RelayTokenRow, entry: &SourceEntry, agent: &str) -> bool {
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

/// Validate and normalize a relay tail path (T1-3 security pre-req).
/// Rejects path traversal (`..`, `.`, `%2e`, `%2f`, `%5c`), backslashes,
/// control characters, query/fragment injection, and any path outside the
/// allowed LLM API families.
pub(crate) fn validate_relay_tail(raw: &str) -> Result<String, &'static str> {
    let tail = raw.trim();
    if tail.is_empty() || tail.starts_with('/') || tail.ends_with("//") {
        return Err("empty or leading-slash relay path");
    }
    if tail.len() > 256 {
        return Err("relay path too long");
    }
    if tail
        .bytes()
        .any(|b| b < 0x21 || b == 0x7f || matches!(b, b'\\' | b'?' | b'#'))
    {
        return Err("disallowed character in relay path");
    }
    let lower = tail.to_ascii_lowercase();
    for bad in ["%2e", "%2f", "%5c", "%00"] {
        if lower.contains(bad) {
            return Err("percent-encoded traversal in relay path");
        }
    }
    let segments: Vec<&str> = tail.split('/').collect();
    if segments
        .iter()
        .any(|seg| seg.is_empty() || *seg == "." || *seg == "..")
    {
        return Err("path traversal segment in relay path");
    }
    // Strip optional leading `v1/` or `v1beta/` version prefix for allowlist check.
    let api_segments: &[&str] = match segments.as_slice() {
        ["v1" | "v1beta", rest @ ..] => rest,
        other => other,
    };
    #[allow(clippy::match_like_matches_macro)]
    let allowed = match api_segments {
        ["messages"]
        | ["messages", "count_tokens"]
        | ["messages", "batches"]
        | ["messages", "batches", _]
        | ["responses"]
        | ["responses", _]
        | ["responses", _, "cancel" | "input_items"]
        | ["chat", "completions"]
        | ["completions"]
        | ["embeddings"]
        | ["models"]
        | ["models", _] => true,
        _ => false,
    };
    if !allowed {
        return Err("relay path is not an allowed model API endpoint");
    }
    Ok(tail.to_string())
}

/// Redact internal cloud infrastructure details (e.g. GCP project IDs /
/// Vertex endpoint URLs like `projects/oppo-gcp-prod-159055/...`) from
/// upstream gateway errors before recording or surfacing them (T1-3).
pub(crate) fn sanitize_upstream_error_text(raw: &str) -> String {
    let mut out = raw.to_string();
    // Redact GCP / Vertex project paths: `projects/<id>/...`
    while let Some(pos) = out.find("projects/") {
        let rest = &out[pos + "projects/".len()..];
        let seg_len = rest
            .find(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_')
            .unwrap_or(rest.len());
        if seg_len == 0 || &rest[..seg_len] == "[redacted]" {
            break;
        }
        let mut next = String::with_capacity(out.len());
        next.push_str(&out[..pos]);
        next.push_str("projects/[redacted]");
        next.push_str(&rest[seg_len..]);
        out = next;
    }
    // Redact raw internal aiplatform/googleapis hostnames when embedded verbatim.
    out.replace("aiplatform.googleapis.com", "[upstream-gateway]")
}

/// The Anthropic error shape every refusal speaks (or OpenAI envelope for Codex).
pub(super) fn error_response(
    status: StatusCode,
    kind: &str,
    message: &str,
    reason_code: &str,
) -> Response {
    error_response_for_agent("claude", status, kind, message, reason_code)
}

pub(crate) fn error_response_for_agent(
    agent: &str,
    status: StatusCode,
    kind: &str,
    message: &str,
    reason_code: &str,
) -> Response {
    let payload = if agent == "codex" {
        json!({
            "error": {
                "message": message,
                "type": kind,
                "code": reason_code
            }
        })
    } else {
        json!({
            "type": "error",
            "error": {"type": kind, "message": message, "reasonCode": reason_code}
        })
    };
    Response::builder()
        .status(status)
        .header(HeaderName::from_static("x-berry-relay-reason"), reason_code)
        .header(HeaderName::from_static("cache-control"), "no-cache")
        .header(HeaderName::from_static("content-type"), "application/json")
        .body(Body::from(payload.to_string()))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

pub(super) fn with_retry_after(response: Response, seconds: u64) -> Response {
    let (mut parts, body) = response.into_parts();
    if let Ok(value) = seconds.to_string().parse() {
        parts
            .headers
            .insert(HeaderName::from_static("retry-after"), value);
    }
    Response::from_parts(parts, body)
}

/// Global in-flight relay call budget (`2.2-W1-04`): permits are taken at the
/// middleware before a call enters the relay and released when its response
/// body finishes or is dropped. Over-budget bursts are refused (429) so a
/// traffic spike can never overrun upstream concurrency.
#[derive(Debug)]
pub struct RelayInflight {
    limit: usize,
    semaphore: Arc<tokio::sync::Semaphore>,
}

impl RelayInflight {
    pub fn new(limit: usize) -> Self {
        let limit = limit.clamp(1, 10_000);
        Self {
            limit,
            semaphore: Arc::new(tokio::sync::Semaphore::new(limit)),
        }
    }

    pub fn limit(&self) -> usize {
        self.limit
    }

    pub fn active(&self) -> usize {
        self.limit
            .saturating_sub(self.semaphore.available_permits())
    }

    pub fn try_acquire(&self) -> Option<tokio::sync::OwnedSemaphorePermit> {
        self.semaphore.clone().try_acquire_owned().ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inflight_budget_refuses_over_budget_and_releases_on_drop() {
        let budget = RelayInflight::new(2);
        assert_eq!(budget.limit(), 2);
        let first = budget.try_acquire().expect("permit 1");
        let second = budget.try_acquire().expect("permit 2");
        assert_eq!(budget.active(), 2);
        assert!(
            budget.try_acquire().is_none(),
            "burst must not exceed limit"
        );
        drop(first);
        assert_eq!(budget.active(), 1);
        let third = budget.try_acquire().expect("released permit reusable");
        drop(second);
        drop(third);
        assert_eq!(budget.active(), 0);
        // Limits clamp to a safe positive range.
        assert_eq!(RelayInflight::new(0).limit(), 1);
        assert_eq!(RelayInflight::new(usize::MAX).limit(), 10_000);
    }
}
