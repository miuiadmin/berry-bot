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
//! Some gateways the hub itself cannot reach — one on a machine's own
//! network, or a proxy on a machine's loopback. When the hub cannot connect
//! to a gateway (and for a while after), the call is handed instead to a
//! machine that can: the one the call comes from, else one that holds the
//! gateway's key. That machine's runner makes exactly the call the hub would
//! have made, with the key where the token was, and carries the gateway's
//! answer back piece by piece; the record of the call names the machine.
//!
//! The relay has its own limits (per session, per address, and for callers
//! without a token), so the router's generic guard leaves its path alone.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::pin::Pin;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::Poll;
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use base64::Engine;
use berry_protocol::{
    ModelCallAuditRow, ModelTokenUsage, RELAY_COMPRESS_ABOVE_BYTES, RunnerRelayAbortParams,
    RunnerRelayChunk, RunnerRelayEnd, RunnerRelayFailed, RunnerRelayHead, RunnerRelayOpenParams,
    dsh_route_address, methods,
};
use berry_store::RelayTokenRow;
use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use serde_json::json;
use sha2::Digest;
use tokio::sync::{Notify, mpsc};

use crate::model_catalog::{Snapshot, SourceEntry};
use crate::state::{AppState, RunnerHandle};

pub(crate) mod breaker;
pub(crate) mod usage;

pub(crate) use breaker::RelayBreaker;
pub(crate) use usage::PriceTable;
use usage::{UsageTap, UsageTotals, utc_day};

/// Largest request body forwarded (32 MiB).
pub const MAX_BODY_BYTES: usize = 32 * 1024 * 1024;
/// How long the gateway may take to answer at all before the call is failed
/// (default 60 s, `BERRY_RELAY_FIRST_BYTE_TIMEOUT_MS`; 5 s..30 min).
fn first_byte_timeout(state: &AppState) -> Duration {
    Duration::from_millis(state.config.relay_first_byte_timeout_ms)
}

/// How long a started stream may stay silent (default 300 s,
/// `BERRY_RELAY_STREAM_IDLE_TIMEOUT_MS`).
fn stream_idle_timeout(state: &AppState) -> Duration {
    Duration::from_millis(state.config.relay_stream_idle_timeout_ms)
}

/// How long an already-started stream may outlive the hub's stop signal
/// (`BERRY_RELAY_DRAIN_MS`; 0 = end at once).
fn drain_window(state: &AppState) -> Duration {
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
const HUB_REACH_EVERY: Duration = Duration::from_secs(5 * 60);
/// How long connecting to a gateway may take before the hub holds that it
/// cannot reach it. A gateway on a machine's own network is a black hole
/// for the hub: no refusal, just no answer.
const REACH_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the hub waits for anything at all back once connected.
const REACH_ANSWER_TIMEOUT: Duration = Duration::from_secs(12);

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
const PRIVATE_PREFIX: &str = "x-berry-";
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
fn error_response(status: StatusCode, kind: &str, message: &str, reason_code: &str) -> Response {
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
    /// Ms to the gateway's first byte; -1 until one came (a call can be
    /// answered in under a millisecond, so 0 is a real time).
    first_byte: AtomicI64,
    written: Mutex<bool>,
    /// A call to an interface a gateway may simply not have (Claude Code's
    /// `count_tokens`): a 404 to it is recorded as an optional miss, not a
    /// failure of the gateway.
    optional_interface: bool,
    /// Track 3-D: governance context (canonical source, namespace, prices,
    /// breaker, usage read from the answer).
    prices: Arc<PriceTable>,
    breaker: Arc<RelayBreaker>,
    namespace: Option<String>,
    agent: String,
    source_id: String,
    usage: Mutex<Option<(ModelTokenUsage, &'static str)>>,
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
        let (agent, source_id) = gateway
            .split_once(':')
            .map(|(agent, source)| (agent.to_string(), source.to_string()))
            .unwrap_or_else(|| (String::new(), gateway.to_string()));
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
                first_byte_ms: None,
                input_tokens: None,
                output_tokens: None,
                cache_read_tokens: None,
                cache_write_tokens: None,
                reasoning_tokens: None,
                cost_usd_micros: None,
                usage_source: None,
            },
            started: Instant::now(),
            bytes_in,
            bytes_out,
            first_byte: AtomicI64::new(-1),
            written: Mutex::new(false),
            optional_interface: false,
            prices: state.relay_prices.clone(),
            breaker: state.relay_breaker.clone(),
            namespace: token.map(|token| token.namespace.clone()),
            agent,
            source_id,
            usage: Mutex::new(None),
        }
    }

    fn set_usage(&self, totals: UsageTotals) {
        let mut usage = self
            .usage
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if usage.is_none() {
            *usage = Some((totals.tokens, totals.source()));
        }
    }

    /// Feed the circuit breaker with how the call went (synchronously, before
    /// the audit row is spawned).
    fn note_breaker(&self, row: &ModelCallAuditRow) {
        if self.source_id.is_empty() {
            return;
        }
        let code = row.reason_code.as_str();
        let is_failure = matches!(
            code,
            "gateway-unreachable"
                | "gateway-first-byte-timeout"
                | "gateway-stream-idle-timeout"
                | "gateway-stream-failed"
                | "gateway-address"
        ) || row
            .status
            .is_some_and(|status| status == 429 || status >= 500);
        let is_success = row
            .status
            .is_some_and(|status| (200..500).contains(&status) && status != 429)
            || row.outcome == "ok";
        if is_failure {
            self.breaker
                .record_failure(&self.source_id, code, crate::state::now_ms());
        } else if is_success {
            self.breaker.record_success(&self.source_id);
        } else if row.outcome != "refused" {
            self.breaker.record_neutral(&self.source_id);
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
        row.reason = reason
            .or_else(|| row.reason.take())
            .map(|r| sanitize_upstream_error_text(&r));
        if let Some(code) = reason_code {
            row.reason_code = code;
        }
        row.bytes_in = self.bytes_in.load(Ordering::Relaxed);
        row.bytes_out = self.bytes_out.load(Ordering::Relaxed);
        row.ms = self.started.elapsed().as_millis() as i64;
        let first_byte = self.first_byte.load(Ordering::Relaxed);
        row.first_byte_ms = (first_byte >= 0).then_some(first_byte);
        let usage = self
            .usage
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let mut tokens = ModelTokenUsage::default();
        if let Some((read, source)) = usage {
            tokens = read;
            row.input_tokens = Some(tokens.input_tokens);
            row.output_tokens = Some(tokens.output_tokens);
            row.cache_read_tokens = Some(tokens.cache_read_tokens);
            row.cache_write_tokens = Some(tokens.cache_write_tokens);
            row.reasoning_tokens = Some(tokens.reasoning_tokens);
            row.usage_source = Some(source.to_string());
            if let Some(model) = row.model.as_deref() {
                row.cost_usd_micros = self.prices.cost_micros(model, &tokens);
            }
        }
        self.note_breaker(&row);
        crate::relay_metrics::observe_call(
            &self.agent,
            outcome,
            row.ms.max(0) as f64 / 1000.0,
            row.first_byte_ms.map(|ms| ms.max(0) as f64 / 1000.0),
        );
        let store = self.store.clone();
        let namespace = self.namespace.clone().unwrap_or_default();
        let agent = self.agent.clone();
        let source_id = self.source_id.clone();
        tokio::spawn(async move {
            if let Err(err) = store.insert_model_call(&row).await {
                tracing::warn!(error = %err, "failed to record a model call");
            }
            // Daily aggregates feed budgets and reports beyond the raw audit
            // retention; refused calls did not reach a gateway and are not
            // counted.
            if row.outcome != "refused"
                && !source_id.is_empty()
                && let (Some(session_id), Some(model)) =
                    (row.session_id.as_deref(), row.model.as_deref())
            {
                let day = utc_day(row.at);
                if let Err(err) = store
                    .record_model_usage(
                        &day,
                        &namespace,
                        session_id,
                        &agent,
                        &source_id,
                        model,
                        &tokens,
                        row.cost_usd_micros.unwrap_or(0),
                        row.at,
                    )
                    .await
                {
                    tracing::warn!(error = %err, "failed to record daily model usage");
                }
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

/// A body for the hop to a machine that takes it compressed: zstd, base64.
/// `None` when it would not compress — the body then goes as it came, which
/// is never wrong, only slower.
fn pack_body(body: &[u8]) -> Option<String> {
    let packed = zstd::stream::encode_all(body, 3).ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(packed))
}

/// Why a request body could not be read whole.
enum BodyReadError {
    /// The body went over [`MAX_BODY_BYTES`].
    TooLarge,
    /// The stream broke while reading it: the caller (or the network between)
    /// stopped sending before the body was whole.
    Read(String),
}

/// Read the request body whole (it is forwarded as it came), up to the limit.
async fn read_body(body: Body, bytes_in: Arc<AtomicI64>) -> Result<Vec<u8>, BodyReadError> {
    use futures_util::StreamExt;
    let mut stream = body.into_data_stream();
    let mut out = Vec::new();
    loop {
        match stream.next().await {
            None => return Ok(out),
            Some(Err(err)) => return Err(BodyReadError::Read(err.to_string())),
            Some(Ok(data)) => {
                if out.len() + data.len() > MAX_BODY_BYTES {
                    return Err(BodyReadError::TooLarge);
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
// Which gateways the hub cannot reach, and the calls machines make for it
// ---------------------------------------------------------------------------

/// What the hub knows of its own reach of each gateway, and until when it
/// holds it. A gateway it cannot connect to is called through a machine
/// until a call or the hub's next try gets through.
#[derive(Default)]
pub struct RelayRoutes {
    unreachable: Mutex<HashMap<String, i64>>,
    /// When the hub last tried its gateways itself.
    tried: Mutex<Option<Instant>>,
}

impl RelayRoutes {
    /// Note that the hub could not connect to `source`. Whether that is news.
    pub fn mark_unreachable(&self, source: &str, now_ms: i64) -> bool {
        self.note_reach(source, false, now_ms)
    }

    /// Note what the hub's own try of `source` came to, and whether the hub
    /// held the opposite before.
    pub fn note_reach(&self, source: &str, reachable: bool, now_ms: i64) -> bool {
        let mut unreachable = self
            .unreachable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if reachable {
            unreachable.remove(source).is_some()
        } else {
            unreachable
                .insert(source.to_string(), now_ms + UNREACHABLE_FOR_MS)
                .is_none()
        }
    }

    /// Forget what was learned about `source` (it was readdressed, re-pinned
    /// or removed): the next call starts fresh.
    pub fn forget(&self, source: &str) {
        self.unreachable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(source);
    }

    /// Whether the hub holds that it cannot reach `source`.
    pub fn is_unreachable(&self, source: &str, now_ms: i64) -> bool {
        self.unreachable
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(source)
            .is_some_and(|until| *until > now_ms)
    }
}

/// How a call the hub handed to a machine ended, for its reader when the
/// pieces run out.
#[derive(Debug, Clone)]
pub enum CallClosed {
    /// The gateway's answer is over, whole.
    Ended,
    /// It broke, and why (the code says which way).
    Broke(String, &'static str),
}

/// A call a machine is making for the hub, while the hub reads it.
#[derive(Clone)]
pub struct RelayCallSlot {
    pub call_id: String,
    /// The runner connection the call was handed to: pieces of it come from
    /// that connection or from none.
    pub conn_id: u64,
    /// The answer as it arrived and is not read yet, and whether the machine
    /// has been asked to hold off reading the gateway.
    pub answer: Arc<AnswerBuffer>,
    pub closed: Arc<Mutex<Option<CallClosed>>>,
}

/// What the hub holds of one machine-made answer for its caller: the pieces
/// not read yet, and whether the machine has been asked to stop reading the
/// gateway. The machine is told of its call — hold, read again, drop — on
/// one queue a task of the call writes to the connection in order: a notice
/// never waits for room on the reader's thread, and never overtakes another.
pub struct AnswerBuffer {
    call_id: String,
    held: Mutex<Held>,
    /// Woken when a piece is added or the call is closed.
    changed: Notify,
    /// Notices for the machine about this call, in the order sent.
    notices: mpsc::UnboundedSender<String>,
}

/// [`AnswerBuffer`]'s state at one moment.
#[derive(Default)]
struct Held {
    pieces: VecDeque<Bytes>,
    bytes: usize,
    /// The machine was told to hold off, and not yet to read again.
    machine_held: bool,
}

impl AnswerBuffer {
    /// A buffer for the call `call_id`, whose notices for the machine go
    /// out on the runner connection's queue `conn`, written by a task of its
    /// own. The task ends when the last holder of the buffer is gone, or
    /// the connection is.
    fn new(call_id: &str, conn: mpsc::Sender<String>) -> Arc<Self> {
        let (notices, mut to_write) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(text) = to_write.recv().await {
                if conn.send(text).await.is_err() {
                    break;
                }
            }
        });
        Arc::new(Self {
            call_id: call_id.to_string(),
            held: Mutex::new(Held::default()),
            changed: Notify::new(),
            notices,
        })
    }

    /// The machine sent a piece of the answer: hold it for the caller, and
    /// ask the machine to hold off once enough is held. `Err` says how much
    /// is held when more is held than ever should be: the piece is not kept,
    /// and the call is dropped.
    fn push(&self, bytes: Bytes) -> Result<(), usize> {
        let mut held = self.held.lock().unwrap_or_else(|p| p.into_inner());
        held.bytes += bytes.len();
        if held.bytes > VIA_MAX_BYTES {
            return Err(held.bytes);
        }
        held.pieces.push_back(bytes);
        if !held.machine_held && held.bytes >= VIA_PAUSE_BYTES {
            held.machine_held = true;
            self.notice(methods::HUB_RELAY_PAUSE);
        }
        drop(held);
        self.changed.notify_one();
        Ok(())
    }

    /// The next piece for the caller, if one is held; the machine is asked
    /// to read again once little enough is.
    fn pop(&self) -> Option<Bytes> {
        let mut held = self.held.lock().unwrap_or_else(|p| p.into_inner());
        let piece = held.pieces.pop_front()?;
        held.bytes -= piece.len();
        if held.machine_held && held.bytes <= VIA_RESUME_BYTES {
            held.machine_held = false;
            self.notice(methods::HUB_RELAY_RESUME);
        }
        Some(piece)
    }

    /// Whether the machine has been asked to hold off.
    #[cfg(test)]
    fn machine_held(&self) -> bool {
        self.held
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .machine_held
    }

    /// The hub will read no further: the call is dropped on the machine.
    fn abort(&self) {
        self.notice(methods::HUB_RELAY_ABORT);
    }

    /// Tell the machine something of its call.
    fn notice(&self, method: &str) {
        let frame = json!({
            "method": method,
            "params": RunnerRelayAbortParams {
                call_id: self.call_id.clone(),
            }
        });
        if let Ok(text) = serde_json::to_string(&frame) {
            let _ = self.notices.send(text);
        }
    }
}

/// Calls machines are making for the hub right now, by call id.
pub type RelayCallSlots = Arc<std::sync::Mutex<HashMap<String, RelayCallSlot>>>;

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
    // A model call waiting for its gateway's first byte is an in-flight
    // request like any other; a hub swap must not have to wait for it (the
    // answer's stream already ends on the stop signal in `until_hub_stops`).
    let mut stop = state.shutdown.subscribe();
    if *stop.borrow() {
        return hub_restarting_response(&agent);
    }
    let call_agent = agent.clone();
    let call = relay_inner(
        State(state.clone()),
        method,
        uri,
        headers,
        Path((agent, gateway, tail)),
        body,
    );
    tokio::select! {
        biased;
        _ = stop.changed() => hub_restarting_response(&call_agent),
        response = call => response,
    }
}

fn hub_restarting_response(agent: &str) -> Response {
    error_response_for_agent(
        agent,
        StatusCode::SERVICE_UNAVAILABLE,
        "api_error",
        "the hub is restarting",
        "hub-shutdown",
    )
}

async fn relay_inner(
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
    if agent != "claude" && agent != "dsh" && agent != "codex" {
        return error_response(
            StatusCode::NOT_FOUND,
            "not_found_error",
            "no such relay",
            "unknown-agent",
        );
    }
    let tail = match validate_relay_tail(&tail) {
        Ok(clean) => clean,
        Err(why) => {
            return error_response_for_agent(
                &agent,
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                why,
                "relay-path-denied",
            );
        }
    };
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
    record.optional_interface = tail
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .is_some_and(|last| last == "count_tokens");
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
        Err(BodyReadError::TooLarge) => {
            record.finish(
                "refused",
                Some("the request body is too large".to_string()),
                Some("body-too-large".to_string()),
            );
            return error_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request_too_large",
                &format!("the request body is over {MAX_BODY_BYTES} bytes"),
                "body-too-large",
            );
        }
        Err(BodyReadError::Read(err)) => {
            // The caller stopped sending before the body was whole (a dropped
            // connection or an aborted CLI): a cancellation on the caller's
            // side, not a request the gateway refused as malformed. Recording
            // it as `bad-request` made these look like gateway-side faults.
            let reason = format!("the request body could not be read: {err}");
            record.finish(
                "cancelled",
                Some(reason.clone()),
                Some("client-body-read-failed".to_string()),
            );
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &reason,
                "client-body-read-failed",
            );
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
    if entry.source.disabled {
        record.finish(
            "refused",
            Some("the gateway is disabled".to_string()),
            Some("gateway-disabled".to_string()),
        );
        return error_response_for_agent(
            &agent,
            StatusCode::FORBIDDEN,
            "permission_error",
            "the gateway is disabled",
            "gateway-disabled",
        );
    }
    record.agent = agent.clone();
    record.source_id = entry.source.id.clone();
    if let Err(retry) = state.relay_breaker.check_at(&record.source_id, now) {
        record.finish(
            "refused",
            Some("the gateway's circuit breaker is open".to_string()),
            Some("gateway-circuit-open".to_string()),
        );
        return with_retry_after(
            error_response_for_agent(
                &agent,
                StatusCode::SERVICE_UNAVAILABLE,
                "api_error",
                "the gateway's circuit breaker is open",
                "gateway-circuit-open",
            ),
            retry,
        );
    }
    let budget_model = record.row.model.clone().unwrap_or_default();
    match state
        .model_catalog
        .check_budgets(
            &token_row.namespace,
            &token_row.session_id,
            &agent,
            &record.source_id,
            &budget_model,
            now,
        )
        .await
    {
        Ok(Some(over)) => {
            record.finish(
                "refused",
                Some(format!(
                    "model budget {} is exhausted ({} spent of {})",
                    over.budget_id, over.spent_usd_micros, over.hard_usd_micros
                )),
                Some("budget-exceeded".to_string()),
            );
            return with_retry_after(
                error_response_for_agent(
                    &agent,
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate_limit_error",
                    "the model budget is exhausted",
                    "budget-exceeded",
                ),
                over.retry_after_seconds,
            );
        }
        Ok(None) => {}
        Err(err) => {
            tracing::warn!(error = %err, "model budget check failed");
            record.finish(
                "error",
                Some("the model budget could not be checked".to_string()),
                Some("budget-check-failed".to_string()),
            );
            return error_response_for_agent(
                &agent,
                StatusCode::SERVICE_UNAVAILABLE,
                "api_error",
                "the model budget could not be checked",
                "budget-check-failed",
            );
        }
    }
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
    let mut forward = HeaderMap::new();
    for (name, value) in headers.iter() {
        if HOP_BY_HOP.contains(&name.as_str())
            || TOKEN_PLACES.contains(&name.as_str())
            || name.as_str().starts_with(PRIVATE_PREFIX)
        {
            continue;
        }
        forward.insert(name.clone(), value.clone());
    }
    let key_value = if token_place == "authorization" {
        format!("Bearer {key}")
    } else {
        key.clone()
    };
    let Ok(key_value) = key_value.parse() else {
        record.finish(
            "error",
            Some("the gateway's key cannot be sent as it is".to_string()),
            Some("gateway-key".to_string()),
        );
        return error_response(
            StatusCode::BAD_GATEWAY,
            "api_error",
            "the gateway's key cannot be sent as it is",
            "gateway-key",
        );
    };
    forward.insert(token_place, key_value);

    // A gateway the hub has found it cannot reach is called through a machine
    // that can (the machine the call comes from, else one that holds the
    // gateway's key). For every other gateway the hub's own call comes first,
    // and a machine takes over only when that call cannot even connect.
    let source_id = entry.source.id.clone();
    let pinned_machine = entry
        .source
        .relay_machine_id
        .as_deref()
        .map(str::trim)
        .filter(|machine| !machine.is_empty());
    let holder = relay_holder(
        &state,
        &snap,
        &source_id,
        &token_row.machine_id,
        pinned_machine,
    )
    .await;
    let machine_possible = body_bytes.len() <= berry_protocol::MAX_RELAY_REASSEMBLED_BYTES;
    let runtime_handle: Option<(String, RunnerHandle)> = {
        let serving = crate::gateway_dispatch::effective_serving_runtime(&snap, &entry.source);
        match serving {
            Some(serving_id) => {
                let runners = state.runners.read().await;
                runners
                    .get(&serving_id)
                    .filter(|handle| handle.relays && handle.gateway_routes)
                    .cloned()
                    .map(|handle| (serving_id, handle))
            }
            None => None,
        }
    };
    // A runtime that takes pushed routes (2.2-W1-08 / P10) serves every call
    // itself: the hub hands the call to that runtime's embedded gateway on
    // loopback and never dials the upstream gateway. A legacy engine source
    // (its address is the embedded gateway itself) is called there with the
    // key it was registered with; every other channel goes with the hub's
    // relay token and its channel id (`x-berry-source-id`).
    let opened = if let Some((serving_id, handle)) = runtime_handle {
        let legacy_loopback =
            crate::model_catalog::ModelCatalog::is_embedded_gateway_url(&entry.source.base_url);
        let (target_url, target_forward) = if legacy_loopback {
            (url.clone(), forward.clone())
        } else {
            let base = if agent == "dsh" {
                dsh_route_address("http://127.0.0.1:18790", Some(protocol))
            } else {
                "http://127.0.0.1:18790".to_string()
            };
            let target_url = format!("{base}/{tail}{query}");
            if reqwest::Url::parse(&target_url).is_err() {
                record.finish(
                    "error",
                    Some("the runtime gateway's address is not a URL".to_string()),
                    Some("gateway-address".to_string()),
                );
                return error_response(
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    "the runtime gateway's address is not a URL",
                    "gateway-address",
                );
            }
            let Some(relay_token) = state.model_catalog.gateway_relay_token(&serving_id) else {
                record.finish(
                    "error",
                    Some("the hub has no secret to authorize its relay to the runtime".to_string()),
                    Some("gateway-no-secret".to_string()),
                );
                return error_response(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "api_error",
                    "the hub has no secret to authorize its relay to the runtime",
                    "gateway-no-secret",
                );
            };
            let token_value = if token_place == "authorization" {
                format!("Bearer {relay_token}")
            } else {
                relay_token
            };
            let Ok(token_value) = token_value.parse() else {
                record.finish(
                    "error",
                    Some("the gateway's key cannot be sent as it is".to_string()),
                    Some("gateway-key".to_string()),
                );
                return error_response(
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    "the gateway's key cannot be sent as it is",
                    "gateway-key",
                );
            };
            let Ok(source_header) = entry.source.id.parse() else {
                record.finish(
                    "error",
                    Some("the channel id cannot be sent as it is".to_string()),
                    Some("gateway-channel".to_string()),
                );
                return error_response(
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    "the channel id cannot be sent as it is",
                    "gateway-channel",
                );
            };
            let mut fwd = forward.clone();
            fwd.insert(token_place, token_value);
            fwd.insert(HeaderName::from_static("x-berry-source-id"), source_header);
            (target_url, fwd)
        };
        match open_via_machine(
            &state,
            &serving_id,
            &handle,
            &method,
            &target_url,
            &target_forward,
            &body_bytes,
            &mut record,
        )
        .await
        {
            Ok(opened) => opened,
            Err(response) => return response,
        }
    } else {
        if let Some(pinned) = pinned_machine {
            // A pinned source never calls its address from the hub: every call
            // goes through the pinned machine's runner. If that machine cannot
            // take it, fail clearly rather than silently trying another path.
            let Some((machine_id, handle)) = holder.filter(|_| machine_possible) else {
                let reason = format!(
                    "the machine pinned to relay this gateway ({pinned}) is not online or cannot relay"
                );
                record.finish(
                    "error",
                    Some(reason.clone()),
                    Some("pinned-machine-offline".to_string()),
                );
                return error_response_for_agent(
                    &agent,
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    &reason,
                    "pinned-machine-offline",
                );
            };
            match open_via_machine(
                &state,
                &machine_id,
                &handle,
                &method,
                &url,
                &forward,
                &body_bytes,
                &mut record,
            )
            .await
            {
                Ok(opened) => opened,
                Err(response) => return response,
            }
        } else {
            let machine_first = machine_possible
                && holder.is_some()
                && state.relay_routes.is_unreachable(&source_id, now);
            let direct = if machine_first {
                None
            } else {
                let attempt =
                    send_direct(&state, &method, &url, &forward, body_bytes.clone()).await;
                if let Err((_, _, true)) = &attempt
                    && state.relay_routes.mark_unreachable(&source_id, now)
                {
                    tracing::info!(
                        source = %source_id,
                        "the hub cannot reach this gateway: its calls go through a machine until it can"
                    );
                }
                Some(attempt)
            };
            // A machine may make the call only when the hub has not sent it at all
            // (the gateway is known to be out of reach) or when connecting itself
            // failed. A call that reached the gateway and then timed out is never
            // resent through a machine: that would duplicate the model call (and its
            // billing) for a request the gateway already has.
            match direct {
                Some(Ok(response)) => Opened::Direct(response),
                Some(Err((reason, code, false))) => {
                    record.finish("error", Some(reason), Some(code.to_string()));
                    return unreachable_response(code);
                }
                other => {
                    let holder = holder.filter(|_| machine_possible);
                    match holder {
                        Some((machine_id, handle)) => match open_via_machine(
                            &state,
                            &machine_id,
                            &handle,
                            &method,
                            &url,
                            &forward,
                            &body_bytes,
                            &mut record,
                        )
                        .await
                        {
                            Ok(opened) => opened,
                            Err(response) => return response,
                        },
                        None => match other {
                            Some(Err((reason, code, _))) => {
                                record.finish("error", Some(reason), Some(code.to_string()));
                                return unreachable_response(code);
                            }
                            // Held unreachable with no machine to call through: the
                            // hub's own try, however it goes.
                            _ => match send_direct(&state, &method, &url, &forward, body_bytes)
                                .await
                            {
                                Ok(response) => Opened::Direct(response),
                                Err((reason, code, _)) => {
                                    record.finish("error", Some(reason), Some(code.to_string()));
                                    return unreachable_response(code);
                                }
                            },
                        },
                    }
                }
            }
        }
    };

    let idle = stream_idle_timeout(&state);
    let (status, mut response_headers, pieces) = match opened {
        Opened::Direct(upstream) => {
            let status =
                StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut response_headers = HeaderMap::new();
            for name in upstream.headers().keys() {
                let Some(value) = upstream.headers().get(name) else {
                    continue;
                };
                if NOT_FORWARDED_BACK.contains(&name.as_str())
                    || name.as_str().starts_with(PRIVATE_PREFIX)
                {
                    continue;
                }
                response_headers.insert(name, value.clone());
            }
            (status, response_headers, direct_pieces(upstream, idle))
        }
        Opened::Machine(machine) => {
            let MachineAnswer {
                head,
                answer,
                guard,
            } = *machine;
            let status = StatusCode::from_u16(head.status).unwrap_or(StatusCode::BAD_GATEWAY);
            let mut response_headers = HeaderMap::new();
            for (name, value) in &head.headers {
                if let (Ok(name), Ok(value)) =
                    (HeaderName::from_bytes(name.as_bytes()), value.parse())
                {
                    // The machine's hop must not carry what the direct hop
                    // does not: hop-by-hop names and every private header.
                    if NOT_FORWARDED_BACK.contains(&name.as_str())
                        || name.as_str().starts_with(PRIVATE_PREFIX)
                    {
                        continue;
                    }
                    response_headers.insert(name, value);
                }
            }
            (
                status,
                response_headers,
                machine_pieces(answer, guard, idle),
            )
        }
    };
    // Error bodies can carry upstream infrastructure details (project ids,
    // internal hostnames); scrub them when configured unless they stream.
    let pieces = if state.config.relay_scrub_error_bodies
        && (status.is_client_error() || status.is_server_error())
        && scrub_error_content_type(&response_headers)
    {
        scrub_error_pieces(pieces)
    } else {
        pieces
    };
    // A stop signal ends a relayed answer after the drain window (0 = at
    // once), saying why, so the swap finishes and the caller hears a reason.
    let pieces = until_hub_stops(pieces, state.shutdown.subscribe(), drain_window(&state));
    record.row.status = Some(status.as_u16() as i64);
    let usage_tap = UsageTap::new(
        response_headers
            .get("content-type")
            .and_then(|value| value.to_str().ok()),
    );
    response_headers.insert("cache-control", "no-cache".parse().unwrap());
    response_headers.insert("x-accel-buffering", "no".parse().unwrap());

    let mut response = Response::builder()
        .status(status)
        .body(answer_body(pieces, record, usage_tap))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response());
    *response.headers_mut() = response_headers;
    response
}

/// The hub's own call to the gateway. `Err` carries what to say of it, the
/// code to record, and whether the gateway could not even be connected to
/// (the one failure a machine may do better at).
async fn send_direct(
    state: &AppState,
    method: &Method,
    url: &str,
    forward: &HeaderMap,
    body: Vec<u8>,
) -> Result<reqwest::Response, (String, &'static str, bool)> {
    let mut request = state.relay_http.request(method.clone(), url);
    for (name, value) in forward.iter() {
        request = request.header(name, value);
    }
    match tokio::time::timeout(first_byte_timeout(state), request.body(body).send()).await {
        Ok(Ok(response)) => Ok(response),
        Ok(Err(err)) => {
            let reason = if err.is_timeout() {
                "the gateway did not answer in time".to_string()
            } else {
                format!("the gateway could not be reached: {err}")
            };
            let code = if err.is_timeout() {
                "gateway-first-byte-timeout"
            } else {
                "gateway-unreachable"
            };
            Err((reason, code, err.is_connect()))
        }
        Err(_) => Err((
            "the gateway did not answer in time".to_string(),
            "gateway-first-byte-timeout",
            false,
        )),
    }
}

/// What the caller is answered when the gateway could not be reached, on
/// the hub's own try or on a machine's.
fn unreachable_response(code: &str) -> Response {
    let (status, message) = match code {
        "gateway-first-byte-timeout" => (
            StatusCode::GATEWAY_TIMEOUT,
            "the gateway did not answer in time",
        ),
        "machine-went-away" => (
            StatusCode::BAD_GATEWAY,
            "the machine that was to make this call went away",
        ),
        "relay_chunks_incomplete" => (
            StatusCode::BAD_GATEWAY,
            "the machine did not receive the complete relay request body",
        ),
        _ => (StatusCode::BAD_GATEWAY, "the gateway could not be reached"),
    };
    error_response(status, "api_error", message, code)
}

// ---------------------------------------------------------------------------
// A call made by a machine
// ---------------------------------------------------------------------------

/// A call as the hub got it through: from the gateway itself, or as a
/// machine carries it back.
enum Opened {
    Direct(reqwest::Response),
    Machine(Box<MachineAnswer>),
}

/// A call a machine is making: the gateway's head, and how its bytes are read.
struct MachineAnswer {
    head: RunnerRelayHead,
    answer: Arc<AnswerBuffer>,
    guard: MachineCall,
}

/// The machine to make a call to `source` on the hub's behalf, when the hub
/// cannot: one that holds the gateway's key — it is a machine that reaches
/// the gateway — the one the call comes from first among them; and when no
/// machine holds it (a key put in by hand), the machine the call comes from.
/// Only a runner that said it makes such calls is asked.
async fn relay_holder(
    state: &AppState,
    snap: &Snapshot,
    source: &str,
    caller: &str,
    pinned_machine: Option<&str>,
) -> Option<(String, RunnerHandle)> {
    let runners = state.runners.read().await;
    let source = source.to_string();
    let asked = |machine_id: &str| {
        runners
            .get(machine_id)
            .filter(|handle| handle.relays)
            .cloned()
            .map(|handle| (machine_id.to_string(), handle))
    };
    // A source pinned to a machine (a shared engine on that machine's
    // loopback) is relayed through that machine for every caller, never the
    // caller's own runner; an offline pinned machine leaves no holder.
    if let Some(machine_id) = pinned_machine {
        return asked(machine_id.trim());
    }
    let holders: Vec<&berry_store::CatalogMachineRow> = snap
        .machines
        .iter()
        .filter(|machine| {
            machine.record.held_here("claude").contains(&source)
                || machine.record.held_here("dsh").contains(&source)
        })
        .collect();
    let from_caller = holders
        .iter()
        .any(|machine| machine.machine_id == caller)
        .then(|| asked(caller))
        .flatten();
    from_caller
        .or_else(|| {
            holders
                .iter()
                .find_map(|machine| asked(&machine.machine_id))
        })
        .or_else(|| asked(caller))
}

/// Hand the call to `handle` and wait for the gateway's head.
#[allow(clippy::too_many_arguments)]
async fn open_via_machine(
    state: &AppState,
    machine_id: &str,
    handle: &RunnerHandle,
    method: &Method,
    url: &str,
    forward: &HeaderMap,
    body: &[u8],
    record: &mut CallRecord,
) -> Result<Opened, Response> {
    let mut headers = BTreeMap::new();
    for (name, value) in forward.iter() {
        let Ok(value) = value.to_str() else {
            record.finish(
                "refused",
                Some("a header of this call cannot be carried".to_string()),
                Some("bad-request".to_string()),
            );
            return Err(error_response(
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                "a header of this call cannot be carried",
                "bad-request",
            ));
        };
        headers.insert(name.as_str().to_string(), value.to_string());
    }
    let call_id = state.gen_id("rc");
    let buffer = AnswerBuffer::new(&call_id, handle.relay_tx.clone());
    let closed = Arc::new(Mutex::new(None));
    let slot = RelayCallSlot {
        call_id: call_id.clone(),
        conn_id: handle.conn_id,
        answer: buffer.clone(),
        closed: closed.clone(),
    };
    // Reads as long as the hub does: dropped when they stop before the
    // answer is over, and then the machine is told to drop the call.
    let guard = MachineCall {
        state: state.clone(),
        call_id: call_id.clone(),
        closed: closed.clone(),
    };
    // To a machine that takes it compressed, a large body goes as zstd: the
    // body of a model call is megabytes of text, and this hop is the slow one.
    let body_zstd_b64 = (handle.relay_zstd && body.len() >= RELAY_COMPRESS_ABOVE_BYTES)
        .then(|| pack_body(body))
        .flatten()
        .filter(|packed| packed.len() <= MAX_VIA_BODY_BYTES);
    // Berry 2.1 (`2.1-W2-02`): if the payload still exceeds the single-frame
    // 6 MiB WS threshold (e.g. multiple uncompressed multimodal images), ship it
    // via ordered 2 MiB `hub.relay_req_chunk` frames before `hub.relay_open`.
    let chunked = body_zstd_b64.is_none() && body.len() > MAX_VIA_BODY_BYTES;
    let mut chunk_count: Option<u32> = None;
    let mut body_sha256: Option<String> = None;
    if chunked {
        let chunks: Vec<&[u8]> = body.chunks(berry_protocol::RELAY_REQ_CHUNK_BYTES).collect();
        let last_idx = chunks.len().saturating_sub(1);
        chunk_count = Some(chunks.len() as u32);
        body_sha256 = Some(hex::encode(sha2::Sha256::digest(body)));
        for (seq, slice) in chunks.into_iter().enumerate() {
            let chunk_params = berry_protocol::RunnerRelayReqChunkParams {
                call_id: call_id.clone(),
                seq: seq as u32,
                data_b64: base64::engine::general_purpose::STANDARD.encode(slice),
                last: seq == last_idx,
            };
            let val = match serde_json::to_value(&chunk_params) {
                Ok(val) => val,
                Err(err) => {
                    record.finish(
                        "error",
                        Some(format!("a relay request chunk could not be written: {err}")),
                        Some("internal".to_string()),
                    );
                    return Err(error_response(
                        StatusCode::BAD_GATEWAY,
                        "api_error",
                        "a relay request chunk could not be written",
                        "relay_chunks_encode_failed",
                    ));
                }
            };
            let frame = crate::ws_util::notification(methods::HUB_RELAY_REQ_CHUNK, val);
            if handle.relay_tx.send(frame.to_string()).await.is_err() {
                record.finish(
                    "error",
                    Some("runner disconnected while sending relay request chunks".to_string()),
                    Some("machine-disconnected".to_string()),
                );
                return Err(error_response(
                    StatusCode::BAD_GATEWAY,
                    "api_error",
                    "the machine disconnected while receiving request chunks",
                    "machine-disconnected",
                ));
            }
        }
    }
    let plain = body_zstd_b64.is_none() && !chunked;
    let params = RunnerRelayOpenParams {
        call_id,
        method: method.as_str().to_string(),
        url: url.to_string(),
        headers,
        body: plain
            .then(|| std::str::from_utf8(body).ok().map(str::to_string))
            .flatten(),
        body_b64: plain
            .then(|| {
                std::str::from_utf8(body)
                    .err()
                    .map(|_| base64::engine::general_purpose::STANDARD.encode(body))
            })
            .flatten(),
        body_zstd_b64,
        chunk_count,
        body_sha256,
    };
    let Ok(params) = serde_json::to_value(&params) else {
        record.finish(
            "error",
            Some("the call could not be written".to_string()),
            Some("internal".to_string()),
        );
        return Err(error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "api_error",
            "the call could not be written",
            "internal",
        ));
    };
    state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(slot.call_id.clone(), slot);
    let answer = crate::state::runner_request(
        state,
        handle,
        methods::HUB_RELAY_OPEN,
        params,
        first_byte_timeout(state),
    )
    .await;
    // A machine still waiting on the gateway is told to stop.
    let head = match answer {
        Ok(value) => serde_json::from_value::<RunnerRelayHead>(value).map_err(|err| {
            (
                "machine-call-failed",
                format!("the machine's answer could not be read: {err}"),
            )
        }),
        Err(rpc) => Err(match rpc.code.as_str() {
            "gateway-unreachable" => (
                "gateway-unreachable",
                format!("the gateway could not be reached ({})", rpc.message),
            ),
            "gateway-first-byte-timeout" | "timeout" => (
                "gateway-first-byte-timeout",
                format!("the gateway did not answer in time ({})", rpc.message),
            ),
            "relay_chunks_incomplete" => (
                "relay_chunks_incomplete",
                format!(
                    "the relay request body arrived incomplete ({})",
                    rpc.message
                ),
            ),
            _ => (
                "machine-went-away",
                format!(
                    "the machine that was to make this call went away ({})",
                    rpc.message
                ),
            ),
        }),
    };
    let head = match head {
        Ok(head) => head,
        Err((code, reason)) => {
            drop(guard);
            record.finish("error", Some(reason), Some(code.to_string()));
            return Err(unreachable_response(code));
        }
    };
    record.row.provider = Some(machine_id.to_string());
    Ok(Opened::Machine(Box::new(MachineAnswer {
        head,
        answer: buffer,
        guard,
    })))
}

/// A call the hub handed to a machine, as long as the hub reads it: when
/// the reading stops before the answer is over, the machine is told to drop
/// the call.
struct MachineCall {
    state: AppState,
    call_id: String,
    /// How the call ended, for the reader when the pieces run out.
    closed: Arc<Mutex<Option<CallClosed>>>,
}

impl Drop for MachineCall {
    fn drop(&mut self) {
        let Some(slot) = take_slot(&self.state, &self.call_id) else {
            // The machine ended the answer itself, or went away.
            return;
        };
        slot.answer.abort();
    }
}

fn take_slot(state: &AppState, call_id: &str) -> Option<RelayCallSlot> {
    state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(call_id)
}

/// End a call from the hub's side: its reader hears why, and the machine is
/// told to stop making it.
fn drop_call(state: &AppState, call_id: &str, reason: String, code: &'static str) {
    let Some(slot) = take_slot(state, call_id) else {
        return;
    };
    close(&slot, CallClosed::Broke(reason, code));
    slot.answer.abort();
}

/// Note how a call ended for its reader, and wake the reader if it is
/// waiting for a piece: the pieces held are read first, then this.
fn close(slot: &RelayCallSlot, how: CallClosed) {
    *slot.closed.lock().unwrap_or_else(|p| p.into_inner()) = Some(how);
    slot.answer.changed.notify_one();
}

/// A frame of a call's answer from a runner. Pieces from a connection other
/// than the one the call was handed to are not its own, and are ignored.
pub fn runner_relay_frame(state: &AppState, conn_id: u64, method: &str, params: serde_json::Value) {
    match method {
        methods::RUNNER_RELAY_CHUNK => {
            let Ok(chunk) = serde_json::from_value::<RunnerRelayChunk>(params) else {
                return;
            };
            let slot = state
                .relay_calls
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get(&chunk.call_id)
                .filter(|slot| slot.conn_id == conn_id)
                .cloned();
            let Some(slot) = slot else {
                return;
            };
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&chunk.data) else {
                drop_call(
                    state,
                    &chunk.call_id,
                    "the machine's bytes did not decode".to_string(),
                    "machine-call-failed",
                );
                return;
            };
            if let Err(held) = slot.answer.push(Bytes::from(bytes)) {
                drop_call(
                    state,
                    &chunk.call_id,
                    format!("the caller reads none of this answer: {held} bytes are held for it"),
                    "machine-buffer-full",
                );
            }
        }
        methods::RUNNER_RELAY_END => {
            let Ok(end) = serde_json::from_value::<RunnerRelayEnd>(params) else {
                return;
            };
            if let Some(slot) =
                take_slot(state, &end.call_id).filter(|slot| slot.conn_id == conn_id)
            {
                close(&slot, CallClosed::Ended);
            }
        }
        methods::RUNNER_RELAY_FAILED => {
            let Ok(failed) = serde_json::from_value::<RunnerRelayFailed>(params) else {
                return;
            };
            if let Some(slot) =
                take_slot(state, &failed.call_id).filter(|slot| slot.conn_id == conn_id)
            {
                let code = if failed.message.ends_with("went silent") {
                    "gateway-stream-idle-timeout"
                } else {
                    "gateway-stream-failed"
                };
                close(&slot, CallClosed::Broke(failed.message, code));
            }
        }
        _ => {}
    }
}

/// No more pieces come from `conn_id`: the calls it was making are over,
/// and their readers hear why.
pub fn runner_went_away(state: &AppState, conn_id: u64) {
    let mut calls = state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    calls.retain(|_, slot| {
        if slot.conn_id != conn_id {
            return true;
        }
        close(
            slot,
            CallClosed::Broke(
                "the machine that made this call went away".to_string(),
                "machine-went-away",
            ),
        );
        false
    });
}

/// Largest body [`http_via_machine`] keeps from a machine's answer.
const HTTP_VIA_MAX_BODY: usize = 256 * 1024;
/// How long one machine's attempt at such a call may take.
const HTTP_VIA_TIMEOUT: Duration = Duration::from_secs(25);

/// Send one small HTTP request through a machine that can reach `url` — the
/// hub itself cannot (a push service the hub's network blocks). It goes
/// through the same `hub.relay_open` path a gateway call takes: the runner
/// makes the request exactly as given and carries the answer back. Tries
/// each runner that said it makes such calls, the given namespace first.
/// Returns the status and the (bounded) body; the error names why the last
/// attempt failed.
pub async fn http_via_machine(
    state: &AppState,
    method: &str,
    url: &str,
    headers: BTreeMap<String, String>,
    body: &[u8],
    namespace: &str,
) -> Result<(u16, Vec<u8>), String> {
    let handles: Vec<RunnerHandle> = {
        let runners = state.runners.read().await;
        let mut same: Vec<RunnerHandle> = Vec::new();
        let mut other: Vec<RunnerHandle> = Vec::new();
        for handle in runners.values().filter(|handle| handle.relays) {
            if handle.namespace == namespace {
                same.push(handle.clone());
            } else {
                other.push(handle.clone());
            }
        }
        same.extend(other);
        same
    };
    if handles.is_empty() {
        return Err("no machine can make calls for the hub".to_string());
    }
    let mut last = "no machine answered".to_string();
    for handle in handles {
        match machine_http(state, &handle, method, url, &headers, body).await {
            Ok(answer) => return Ok(answer),
            Err(reason) => last = reason,
        }
    }
    Err(last)
}

async fn machine_http(
    state: &AppState,
    handle: &RunnerHandle,
    method: &str,
    url: &str,
    headers: &BTreeMap<String, String>,
    body: &[u8],
) -> Result<(u16, Vec<u8>), String> {
    let call_id = state.gen_id("http");
    let answer = AnswerBuffer::new(&call_id, handle.relay_tx.clone());
    let closed: Arc<Mutex<Option<CallClosed>>> = Arc::new(Mutex::new(None));
    state
        .relay_calls
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            call_id.clone(),
            RelayCallSlot {
                call_id: call_id.clone(),
                conn_id: handle.conn_id,
                answer: answer.clone(),
                closed: closed.clone(),
            },
        );
    let stop = |state: &AppState| {
        if let Some(slot) = take_slot(state, &call_id) {
            slot.answer.abort();
        }
    };
    let params = RunnerRelayOpenParams {
        call_id: call_id.clone(),
        method: method.to_string(),
        url: url.to_string(),
        headers: headers.clone(),
        body: std::str::from_utf8(body).ok().map(str::to_string),
        body_b64: std::str::from_utf8(body)
            .err()
            .map(|_| base64::engine::general_purpose::STANDARD.encode(body)),
        // The hub's own small calls (a probe, a collect) go as they are.
        body_zstd_b64: None,
        chunk_count: None,
        body_sha256: None,
    };
    let Ok(params) = serde_json::to_value(&params) else {
        stop(state);
        return Err("the call could not be written".to_string());
    };
    let head = match crate::state::runner_request(
        state,
        handle,
        methods::HUB_RELAY_OPEN,
        params,
        HTTP_VIA_TIMEOUT,
    )
    .await
    {
        Ok(value) => serde_json::from_value::<RunnerRelayHead>(value)
            .map_err(|err| format!("the machine's answer could not be read: {err}")),
        Err(rpc) => Err(format!("{}: {}", rpc.code, rpc.message)),
    };
    let head = match head {
        Ok(head) => head,
        Err(reason) => {
            stop(state);
            return Err(reason);
        }
    };
    let mut body_out: Vec<u8> = Vec::new();
    let deadline = Instant::now() + HTTP_VIA_TIMEOUT;
    loop {
        while let Some(bytes) = answer.pop() {
            if body_out.len() + bytes.len() > HTTP_VIA_MAX_BODY {
                stop(state);
                return Err("the machine's answer was larger than this call keeps".to_string());
            }
            body_out.extend_from_slice(&bytes);
        }
        let how = closed
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(how) = how {
            return match how {
                CallClosed::Ended => Ok((head.status, body_out)),
                CallClosed::Broke(reason, code) => Err(format!("{code}: {reason}")),
            };
        }
        let now = Instant::now();
        if now >= deadline {
            stop(state);
            return Err("the machine did not finish the call in time".to_string());
        }
        tokio::select! {
            _ = answer.changed.notified() => {}
            _ = tokio::time::sleep(deadline - now) => {}
        }
    }
}

/// Try every gateway the hub holds a key for, from the hub itself, and hold
/// what came of each: which calls the hub makes itself and which it hands to
/// a machine. Only connecting is asked of a gateway — whether it answers at
/// all is what a call finds out — so a slow one is not mistaken for one the
/// hub has no way to. No key is sent. On the catalog's probe rhythm, no more
/// often than [`HUB_REACH_EVERY`].
pub async fn probe_hub_reach(state: &AppState) {
    if state
        .relay_routes
        .tried
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .is_some_and(|at| at.elapsed() < HUB_REACH_EVERY)
    {
        return;
    }
    let snap = state.model_catalog.snapshot().await;
    let gateways: Vec<(String, String)> = snap
        .sources
        .iter()
        .filter(|entry| entry.source.serves("claude") || entry.source.serves("dsh"))
        .filter(|entry| entry.source.relay_machine_id.is_none())
        .filter(|entry| {
            state
                .model_catalog
                .open_key(&snap, &entry.source.id)
                .is_some()
        })
        .map(|entry| (entry.source.id.clone(), entry.source.base_url.clone()))
        .collect();
    if gateways.is_empty() {
        // Nothing to try yet: the first key to arrive is tried on the next tick.
        return;
    }
    *state
        .relay_routes
        .tried
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Instant::now());
    let tries = futures_util::future::join_all(gateways.iter().map(|(id, base)| async move {
        let root = format!("{}/", base.trim().trim_end_matches('/'));
        let tried = reach_http()
            .get(&root)
            .timeout(REACH_ANSWER_TIMEOUT)
            .send()
            .await;
        let (reachable, why) = match tried {
            // Anything back — a refusal included — means the hub got through.
            Ok(response) => (true, format!("http-{}", response.status().as_u16())),
            Err(err) if err.is_connect() => (false, "connect".to_string()),
            // Connected, and no answer in time: a slow gateway, not an
            // unreachable one.
            Err(err) if err.is_timeout() => (true, "slow".to_string()),
            Err(_) => (false, "request".to_string()),
        };
        (id, reachable, why)
    }))
    .await;
    let now = crate::state::now_ms();
    for (id, reachable, why) in tries {
        if state.relay_routes.note_reach(id, reachable, now) {
            tracing::info!(
                source = %id,
                reachable,
                why = %why,
                "what the hub itself can reach changed"
            );
        }
    }
}

/// The client the hub tries its gateways with: no redirects (where it landed
/// is what it asked of), connecting on its own short clock.
fn reach_http() -> &'static reqwest::Client {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    HTTP.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(REACH_CONNECT_TIMEOUT)
            .build()
            .expect("a reach http client")
    })
}

// ---------------------------------------------------------------------------
// The answer, as it comes back
// ---------------------------------------------------------------------------

/// One step of an answer.
enum Piece {
    Data(Bytes),
    /// The gateway's answer is over, whole.
    Ended,
    /// It broke before that.
    Broke {
        reason: String,
        code: &'static str,
    },
}

/// The gateway's bytes as they come from the gateway: nothing after its
/// last piece, whether it ended or broke.
fn direct_pieces(
    upstream: reqwest::Response,
    idle: Duration,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    Box::pin(futures_util::stream::unfold(
        Some(upstream),
        move |state| async move {
            let mut upstream = state?;
            match tokio::time::timeout(idle, upstream.chunk()).await {
                Ok(Ok(Some(bytes))) => Some((Piece::Data(bytes), Some(upstream))),
                Ok(Ok(None)) => Some((Piece::Ended, None)),
                Ok(Err(err)) => Some((
                    Piece::Broke {
                        reason: format!("the gateway's stream broke: {err}"),
                        code: "gateway-stream-failed",
                    },
                    None,
                )),
                Err(_) => Some((
                    Piece::Broke {
                        reason: "the gateway's stream went silent".to_string(),
                        code: "gateway-stream-idle-timeout",
                    },
                    None,
                )),
            }
        },
    ))
}

/// The gateway's bytes as a machine carries them back: the pieces the hub
/// holds, then — when none is left — how the call ended, if it has. The call
/// lives as long as the reading does: when the reading stops before the
/// answer is over, the machine is told to drop the call. A wait for the
/// machine's next piece is timed as the gateway's own silence: the machine
/// is asked to hold off only while the caller still has pieces to read.
fn machine_pieces(
    answer: Arc<AnswerBuffer>,
    guard: MachineCall,
    idle: Duration,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    Box::pin(futures_util::stream::unfold(
        Some((answer, guard)),
        move |state| async move {
            let (answer, guard) = state?;
            loop {
                if let Some(bytes) = answer.pop() {
                    return Some((Piece::Data(bytes), Some((answer, guard))));
                }
                // Nothing is held: the call may have ended meanwhile.
                let how = guard
                    .closed
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .take();
                if let Some(how) = how {
                    // The machine is done sending — or was told to be.
                    let piece = match how {
                        CallClosed::Ended => Piece::Ended,
                        CallClosed::Broke(reason, code) => Piece::Broke { reason, code },
                    };
                    return Some((piece, None));
                }
                tokio::select! {
                    _ = answer.changed.notified() => {}
                    _ = tokio::time::sleep(idle) => {
                        return Some((
                            Piece::Broke {
                                reason: "the gateway's stream went silent".to_string(),
                                code: "gateway-stream-idle-timeout",
                            },
                            None,
                        ));
                    }
                }
            }
        },
    ))
}

/// Scrub error response bodies (small JSON/text bodies) for upstream
/// infrastructure details before they reach the caller. Only called for
/// 4xx/5xx responses; streaming bodies are untouched.
fn scrub_error_content_type(headers: &HeaderMap) -> bool {
    let content_type = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    !content_type.contains("event-stream")
        && (content_type.is_empty()
            || content_type.contains("json")
            || content_type.contains("text/plain"))
}

const MAX_ERROR_BODY_SCRUB_BYTES: usize = 64 * 1024;

/// Buffer at most [`MAX_ERROR_BODY_SCRUB_BYTES`] of an error response, scrub
/// it with [`sanitize_upstream_error_text`], and pass the rest through. Any
/// parse over the bound simply stops scrubbing and passes the bytes as they
/// came — a body is never truncated or failed because of this.
fn scrub_error_pieces(
    pieces: Pin<Box<dyn Stream<Item = Piece> + Send>>,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    type State = (Pin<Box<dyn Stream<Item = Piece> + Send>>, Vec<u8>, bool);
    Box::pin(futures_util::stream::unfold(
        Some((pieces, Vec::new(), false)) as Option<State>,
        |state| async move {
            let (mut pieces, mut buffered, passthrough) = state?;
            loop {
                match pieces.next().await {
                    Some(Piece::Data(bytes)) => {
                        if passthrough {
                            return Some((Piece::Data(bytes), Some((pieces, buffered, true))));
                        }
                        if buffered.len() + bytes.len() > MAX_ERROR_BODY_SCRUB_BYTES {
                            let mut out = Vec::with_capacity(buffered.len() + bytes.len());
                            out.extend_from_slice(&buffered);
                            out.extend_from_slice(&bytes);
                            buffered.clear();
                            return Some((
                                Piece::Data(Bytes::from(out)),
                                Some((pieces, buffered, true)),
                            ));
                        }
                        buffered.extend_from_slice(&bytes);
                    }
                    Some(terminal @ (Piece::Ended | Piece::Broke { .. })) => {
                        if passthrough || buffered.is_empty() {
                            return Some((terminal, None));
                        }
                        let text = String::from_utf8_lossy(&buffered);
                        let scrubbed = sanitize_upstream_error_text(&text).into_bytes();
                        let tail = Box::pin(futures_util::stream::iter([terminal]))
                            as Pin<Box<dyn Stream<Item = Piece> + Send>>;
                        return Some((
                            Piece::Data(Bytes::from(scrubbed)),
                            Some((tail, Vec::new(), true)),
                        ));
                    }
                    None => return None,
                }
            }
        },
    ))
}

/// The caller's body: the pieces as they come, each timed as the relay's
/// limits say, and the call written down when it is over — however it ends.
/// Ends a relayed answer when the hub is stopping: with `drain` = 0 at once,
/// otherwise once the drain window passes. The stream yields a
/// `hub-shutdown` break so the call's record finishes with a reason and the
/// caller hears why; the swap then does not wait for a model call forever.
fn until_hub_stops(
    pieces: Pin<Box<dyn Stream<Item = Piece> + Send>>,
    shutdown: tokio::sync::watch::Receiver<bool>,
    drain: Duration,
) -> Pin<Box<dyn Stream<Item = Piece> + Send>> {
    fn stopped() -> Piece {
        Piece::Broke {
            reason: "the hub is restarting".to_string(),
            code: "hub-shutdown",
        }
    }
    Box::pin(futures_util::stream::unfold(
        Some((pieces, shutdown, None::<tokio::time::Instant>)),
        move |state| async move {
            let (mut pieces, mut shutdown, mut deadline) = state?;
            loop {
                if deadline.is_none() && *shutdown.borrow() {
                    if drain.is_zero() {
                        return Some((stopped(), None));
                    }
                    deadline = Some(tokio::time::Instant::now() + drain);
                }
                let step = if let Some(at) = deadline {
                    tokio::select! {
                        biased;
                        _ = tokio::time::sleep_until(at) => return Some((stopped(), None)),
                        piece = pieces.next() => Some(piece),
                    }
                } else {
                    tokio::select! {
                        biased;
                        _ = shutdown.changed() => None,
                        piece = pieces.next() => Some(piece),
                    }
                };
                match step {
                    None => continue,
                    Some(None) => return None,
                    Some(Some(piece)) => {
                        let terminal = matches!(piece, Piece::Ended | Piece::Broke { .. });
                        let next = if terminal {
                            None
                        } else {
                            Some((pieces, shutdown, deadline))
                        };
                        return Some((piece, next));
                    }
                }
            }
        },
    ))
}

fn answer_body(
    mut pieces: Pin<Box<dyn Stream<Item = Piece> + Send>>,
    record: CallRecord,
    tap: UsageTap,
) -> Body {
    let mut tap = Some(tap);
    let stream =
        futures_util::stream::poll_fn(move |cx| -> Poll<Option<Result<Bytes, std::io::Error>>> {
            if record.started.elapsed() > MAX_CALL {
                if let Some(tap) = tap.take() {
                    record.set_usage(tap.finish());
                }
                record.finish(
                    "error",
                    Some("the call ran past the hub's time limit".to_string()),
                    Some("hub-time-limit".to_string()),
                );
                return Poll::Ready(Some(Err(std::io::Error::other(
                    "the call ran past the hub's time limit",
                ))));
            }
            match pieces.as_mut().poll_next(cx) {
                Poll::Ready(Some(Piece::Data(bytes))) => {
                    if let Some(tap) = tap.as_mut() {
                        tap.feed(&bytes);
                    }
                    record
                        .bytes_out
                        .fetch_add(bytes.len() as i64, Ordering::Relaxed);
                    // The first byte is the one that says how long the gateway
                    // made the model wait; the rest is the stream's own length.
                    let _ = record.first_byte.compare_exchange(
                        -1,
                        record.started.elapsed().as_millis() as i64,
                        Ordering::Relaxed,
                        Ordering::Relaxed,
                    );
                    Poll::Ready(Some(Ok(bytes)))
                }
                Poll::Ready(Some(Piece::Ended)) => {
                    if let Some(tap) = tap.take() {
                        record.set_usage(tap.finish());
                    }
                    let status = record.row.status.unwrap_or(0);
                    if status == 404 && record.optional_interface {
                        record.finish(
                            "ok",
                            Some("the gateway has no count_tokens interface (404)".to_string()),
                            Some("optional-miss".to_string()),
                        );
                    } else if (400..600).contains(&status) {
                        record.finish(
                            "error",
                            Some(format!("the gateway answered {status}")),
                            Some(format!("gateway-{status}")),
                        );
                    } else {
                        record.finish("ok", None, Some("ok".to_string()));
                    }
                    Poll::Ready(None)
                }
                Poll::Ready(Some(Piece::Broke { reason, code })) => {
                    if let Some(tap) = tap.take() {
                        record.set_usage(tap.finish());
                    }
                    record.finish("error", Some(reason.clone()), Some(code.to_string()));
                    Poll::Ready(Some(Err(std::io::Error::other(reason))))
                }
                Poll::Ready(None) => {
                    if let Some(tap) = tap.take() {
                        record.set_usage(tap.finish());
                    }
                    Poll::Ready(None)
                }
                Poll::Pending => Poll::Pending,
            }
        });
    Body::from_stream(stream)
}

fn protocol_of<'a>(agent: &str, entry: &'a SourceEntry) -> &'a str {
    match agent {
        "dsh" => entry.source.dsh_protocol(),
        "codex" => entry.source.codex_protocol(),
        _ => berry_protocol::DSH_DEFAULT_PROTOCOL,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_large_body_is_packed_many_times_over_and_reads_back_the_same() {
        // The body of a model call: a long conversation as JSON text.
        let body: String = (0..20_000)
            .map(|i| format!("{{\"role\":\"user\",\"content\":\"line {i} of a long conversation that repeats itself\"}}\n"))
            .collect();
        let body = body.into_bytes();
        let packed = pack_body(&body).expect("text always compresses");
        let packed_bytes = base64::engine::general_purpose::STANDARD
            .decode(packed.as_bytes())
            .expect("the packed body is base64");
        let unpacked =
            zstd::stream::decode_all(&packed_bytes[..]).expect("the packed body is zstd");
        assert_eq!(unpacked, body);
        assert!(
            packed.len() * 5 < body.len(),
            "a conversation packs several times over: {} → {}",
            body.len(),
            packed.len()
        );
        assert!(RELAY_COMPRESS_ABOVE_BYTES < body.len());
    }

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

    /// The next notice written for the machine, as its method.
    async fn notice(written: &mut mpsc::Receiver<String>) -> Option<&'static str> {
        let Ok(Some(text)) = tokio::time::timeout(Duration::from_secs(2), written.recv()).await
        else {
            return None;
        };
        let frame: serde_json::Value = serde_json::from_str(&text).expect("a frame");
        let method = frame["method"].as_str()?;
        [
            methods::HUB_RELAY_PAUSE,
            methods::HUB_RELAY_RESUME,
            methods::HUB_RELAY_ABORT,
        ]
        .into_iter()
        .find(|known| *known == method)
    }

    #[tokio::test]
    async fn an_answer_is_held_for_a_slow_caller_and_the_machine_is_asked_to_wait() {
        let (conn, mut written) = mpsc::channel(8);
        let buffer = AnswerBuffer::new("rc_1", conn);
        let mib = Bytes::from(vec![b'x'; 1024 * 1024]);
        // A burst far past what the caller has read is held, not dropped,
        // and the machine is asked to wait once enough is held — once.
        for _ in 0..20 {
            buffer.push(mib.clone()).expect("held");
        }
        assert_eq!(notice(&mut written).await, Some(methods::HUB_RELAY_PAUSE));
        assert_eq!(notice(&mut written).await, None);
        // The caller reads: the machine is asked to read again once little is left …
        for _ in 0..18 {
            assert_eq!(buffer.pop().expect("held").len(), mib.len());
        }
        assert_eq!(notice(&mut written).await, Some(methods::HUB_RELAY_RESUME));
        assert!(!buffer.machine_held());
        assert!(buffer.pop().is_some() && buffer.pop().is_some() && buffer.pop().is_none());
        // … and a burst after that asks again.
        for _ in 0..8 {
            buffer.push(mib.clone()).expect("held");
        }
        assert_eq!(notice(&mut written).await, Some(methods::HUB_RELAY_PAUSE));
        buffer.abort();
        assert_eq!(notice(&mut written).await, Some(methods::HUB_RELAY_ABORT));
    }

    #[tokio::test]
    async fn a_caller_that_reads_nothing_loses_the_call() {
        let (conn, _written) = mpsc::channel(8);
        let buffer = AnswerBuffer::new("rc_1", conn);
        let mib = Bytes::from(vec![b'x'; 1024 * 1024]);
        for _ in 0..VIA_MAX_BYTES / mib.len() {
            buffer.push(mib.clone()).expect("held");
        }
        assert_eq!(buffer.push(mib.clone()), Err(VIA_MAX_BYTES + mib.len()));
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
    fn the_hub_holds_what_it_knows_of_a_gateway_until_it_tries_again() {
        let routes = RelayRoutes::default();
        assert!(!routes.is_unreachable("src_a", 1_000));
        assert!(routes.note_reach("src_a", false, 1_000), "news");
        assert!(routes.is_unreachable("src_a", 1_000 + UNREACHABLE_FOR_MS - 1));
        assert!(!routes.is_unreachable("src_a", 1_000 + UNREACHABLE_FOR_MS));
        assert!(!routes.note_reach("src_a", false, 2_000), "already held");
        assert!(routes.note_reach("src_a", true, 3_000), "a change");
        assert!(!routes.is_unreachable("src_a", 3_000));
        assert!(
            !routes.note_reach("src_b", true, 3_000),
            "nothing was held of it"
        );
    }

    #[test]
    fn the_caller_address_is_the_forwarded_hop_or_anonymous() {
        let mut headers = HeaderMap::new();
        assert_eq!(caller_address(&headers), "anonymous");
        headers.insert("x-forwarded-for", "203.0.113.5, 10.0.0.1".parse().unwrap());
        assert_eq!(caller_address(&headers), "ip:203.0.113.5");
    }

    #[test]
    fn relay_tail_allowlist_blocks_traversal_and_non_model_paths() {
        for ok in [
            "messages",
            "v1/messages",
            "v1/messages/count_tokens",
            "responses",
            "v1/responses",
            "v1/responses/resp_123/cancel",
            "chat/completions",
            "v1/chat/completions",
            "models",
            "models/gemini-4:streamGenerateContent",
            "v1beta/models/gemini-4:generateContent",
        ] {
            assert!(validate_relay_tail(ok).is_ok(), "should allow {ok}");
        }
        for bad in [
            "",
            "/v1/messages",
            "../admin",
            "v1/../admin/keys",
            "v1/%2e%2e/admin",
            "v1/messages%2f..%2fadmin",
            "v1\\messages",
            "admin/users",
            "v1/billing/keys",
            "messages?foo=bar",
            "messages#frag",
        ] {
            assert!(validate_relay_tail(bad).is_err(), "should block {bad}");
        }
    }

    #[tokio::test]
    async fn codex_relay_errors_use_openai_envelope() {
        let resp = error_response_for_agent(
            "codex",
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "bad path",
            "relay-path-denied",
        );
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(resp.into_body(), 16 * 1024)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            body.get("type").is_none(),
            "OpenAI envelope has no top-level type: {body}"
        );
        assert_eq!(body["error"]["code"], "relay-path-denied");
        assert_eq!(body["error"]["message"], "bad path");
    }

    #[test]
    fn upstream_error_text_redacts_gcp_project_ids_and_vertex_hosts() {
        let raw = "POST https://aiplatform.googleapis.com/v1/projects/oppo-gcp-prod-159055/locations/global/chat: 400";
        let clean = sanitize_upstream_error_text(raw);
        assert!(!clean.contains("oppo-gcp-prod-159055"), "{clean}");
        assert!(!clean.contains("aiplatform.googleapis.com"), "{clean}");
        assert!(clean.contains("projects/[redacted]"), "{clean}");
        assert!(clean.contains("[upstream-gateway]"), "{clean}");
    }

    #[tokio::test]
    async fn scrub_error_pieces_redacts_small_error_bodies_and_passes_oversize_through() {
        let raw = br#"{"error":{"message":"HTTP \u8bf7\u6c42 projects/oppo-gcp-prod-159055 at aiplatform.googleapis.com failed"}}"#;
        let pieces: Pin<Box<dyn Stream<Item = Piece> + Send>> =
            Box::pin(futures_util::stream::iter(vec![
                Piece::Data(Bytes::from_static(raw)),
                Piece::Ended,
            ]));
        let out: Vec<Piece> = scrub_error_pieces(pieces).collect().await;
        let mut bytes = Vec::new();
        for piece in out {
            if let Piece::Data(data) = piece {
                bytes.extend_from_slice(&data);
            }
        }
        let text = String::from_utf8(bytes).unwrap();
        assert!(!text.contains("oppo-gcp-prod-159055"), "{text}");
        assert!(!text.contains("aiplatform.googleapis.com"), "{text}");
        assert!(text.contains("projects/[redacted]"), "{text}");
        assert!(text.contains("[upstream-gateway]"), "{text}");

        // Over the scrub bound: passed through untouched.
        let big = vec![b'x'; MAX_ERROR_BODY_SCRUB_BYTES + 32];
        let pieces: Pin<Box<dyn Stream<Item = Piece> + Send>> =
            Box::pin(futures_util::stream::iter(vec![
                Piece::Data(Bytes::from(big.clone())),
                Piece::Ended,
            ]));
        let out: Vec<Piece> = scrub_error_pieces(pieces).collect().await;
        let mut bytes = Vec::new();
        for piece in out {
            if let Piece::Data(data) = piece {
                bytes.extend_from_slice(&data);
            }
        }
        assert_eq!(bytes, big);
    }

    #[tokio::test]
    async fn until_hub_stops_ends_at_once_without_a_drain_window() {
        let (tx, rx) = tokio::sync::watch::channel(false);
        let pieces: Pin<Box<dyn Stream<Item = Piece> + Send>> =
            Box::pin(futures_util::stream::unfold(0u8, |index| async move {
                if index < 5 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    Some((Piece::Data(Bytes::from(vec![index])), index + 1))
                } else {
                    Some((Piece::Ended, index + 1))
                }
            }));
        let wrapped = until_hub_stops(pieces, rx, Duration::ZERO);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let _ = tx.send(true);
        });
        let out: Vec<Piece> = wrapped.collect().await;
        assert_eq!(out.len(), 1);
        assert!(matches!(
            &out[0],
            Piece::Broke {
                code: "hub-shutdown",
                ..
            }
        ));
    }

    #[tokio::test]
    async fn until_hub_stops_lets_in_flight_stream_drain_then_breaks() {
        let (tx, rx) = tokio::sync::watch::channel(false);
        let pieces: Pin<Box<dyn Stream<Item = Piece> + Send>> =
            Box::pin(futures_util::stream::unfold(0u8, |index| async move {
                if index < 6 {
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    Some((Piece::Data(Bytes::from(vec![index])), index + 1))
                } else {
                    Some((Piece::Ended, index + 1))
                }
            }));
        let wrapped = until_hub_stops(pieces, rx, Duration::from_millis(40));
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            let _ = tx.send(true);
        });
        let out: Vec<Piece> = wrapped.collect().await;
        let data = out
            .iter()
            .filter(|piece| matches!(piece, Piece::Data(_)))
            .count();
        assert!(data >= 1, "in-flight pieces still flowed: {data}");
        assert!(
            matches!(
                out.last(),
                Some(Piece::Broke {
                    code: "hub-shutdown",
                    ..
                })
            ),
            "drain must end with hub-shutdown"
        );
    }
}
