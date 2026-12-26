//! Outbound event notifications (webhook / Telegram / ServerChan).
//!
//! Notifications are strictly outbound HTTP calls made by the hub on selected
//! events (permission requests, questions, and optionally `turn.ended`). They
//! are best-effort: failures are logged at `warn` and never affect event
//! persistence or broadcasting. No protocol frame or stored state is involved.

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;

/// Number of recently-notified event ids retained for deduplication.
pub const SEEN_CAPACITY: usize = 1024;
/// Maximum number of characters kept in a notification's `text` body.
pub const MAX_TEXT_CHARS: usize = 1000;
/// Default Telegram Bot API base URL.
pub const DEFAULT_TELEGRAM_API_BASE: &str = "https://api.telegram.org";
/// Default ServerChan API base URL.
pub const DEFAULT_SERVERCHAN_API_BASE: &str = "https://sctapi.ftqq.com";
/// Default per-request timeout in milliseconds.
pub const DEFAULT_NOTIFY_TIMEOUT_MS: u64 = 5000;
/// Bounded queue capacity for detached notifications (M-13).
pub const NOTIFY_QUEUE_CAPACITY: usize = 256;
/// Fixed number of detached notification worker tasks (bounded concurrency).
pub const NOTIFY_WORKERS: usize = 4;

/// When `turn.ended` events should produce a notification
/// (`BERRY_NOTIFY_TURN_END`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TurnEndMode {
    /// Notify unless `outcome == "completed"` (the default).
    #[default]
    Failed,
    /// Notify for every `turn.ended` outcome.
    All,
    /// Never notify for `turn.ended`.
    Off,
}

impl TurnEndMode {
    /// Parse `BERRY_NOTIFY_TURN_END`; blank/unknown values fall back to
    /// [`TurnEndMode::Failed`]. Matching is case-insensitive.
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("all") => Self::All,
            Some("off") => Self::Off,
            _ => Self::Failed,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Failed => "failed",
            Self::All => "all",
            Self::Off => "off",
        }
    }
}

/// Notification sink configuration. Empty `Option`s disable that sink.
///
/// Token-like values are redacted in `Debug` output so logging the config can
/// never leak a webhook secret, bot token or ServerChan send key.
#[derive(Clone, PartialEq, Eq)]
pub struct NotifyConfig {
    /// `BERRY_NOTIFY_WEBHOOK_URL`.
    pub webhook_url: Option<String>,
    /// `BERRY_TELEGRAM_BOT_TOKEN`.
    pub telegram_bot_token: Option<String>,
    /// `BERRY_TELEGRAM_CHAT_ID`.
    pub telegram_chat_id: Option<String>,
    /// `BERRY_TELEGRAM_API_BASE` (default `https://api.telegram.org`).
    pub telegram_api_base: String,
    /// `BERRY_SERVERCHAN_SENDKEY`.
    pub serverchan_sendkey: Option<String>,
    /// `BERRY_SERVERCHAN_API_BASE` (default `https://sctapi.ftqq.com`).
    pub serverchan_api_base: String,
    /// `BERRY_NOTIFY_TIMEOUT_MS` (default 5000).
    pub timeout_ms: u64,
    /// `BERRY_NOTIFY_TURN_END` (`failed` | `all` | `off`, default `failed`).
    pub turn_end: TurnEndMode,
}

impl Default for NotifyConfig {
    fn default() -> Self {
        Self {
            webhook_url: None,
            telegram_bot_token: None,
            telegram_chat_id: None,
            telegram_api_base: DEFAULT_TELEGRAM_API_BASE.to_string(),
            serverchan_sendkey: None,
            serverchan_api_base: DEFAULT_SERVERCHAN_API_BASE.to_string(),
            timeout_ms: DEFAULT_NOTIFY_TIMEOUT_MS,
            turn_end: TurnEndMode::Failed,
        }
    }
}

impl std::fmt::Debug for NotifyConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let redacted = |v: &Option<String>| v.as_ref().map(|_| "<redacted>");
        f.debug_struct("NotifyConfig")
            .field("webhook_url", &redacted(&self.webhook_url))
            .field("telegram_bot_token", &redacted(&self.telegram_bot_token))
            .field("telegram_chat_id", &self.telegram_chat_id)
            .field("telegram_api_base", &self.telegram_api_base)
            .field("serverchan_sendkey", &redacted(&self.serverchan_sendkey))
            .field("serverchan_api_base", &self.serverchan_api_base)
            .field("timeout_ms", &self.timeout_ms)
            .field("turn_end", &self.turn_end)
            .finish()
    }
}

impl NotifyConfig {
    /// Build notification configuration from the process environment. Blank
    /// values are treated as unset; invalid values fall back to defaults.
    pub fn from_env() -> Self {
        let telegram_api_base = env_non_empty("BERRY_TELEGRAM_API_BASE")
            .unwrap_or_else(|| DEFAULT_TELEGRAM_API_BASE.to_string());
        let serverchan_api_base = env_non_empty("BERRY_SERVERCHAN_API_BASE")
            .unwrap_or_else(|| DEFAULT_SERVERCHAN_API_BASE.to_string());
        Self {
            webhook_url: env_non_empty("BERRY_NOTIFY_WEBHOOK_URL"),
            telegram_bot_token: env_non_empty("BERRY_TELEGRAM_BOT_TOKEN"),
            telegram_chat_id: env_non_empty("BERRY_TELEGRAM_CHAT_ID"),
            telegram_api_base,
            serverchan_sendkey: env_non_empty("BERRY_SERVERCHAN_SENDKEY"),
            serverchan_api_base,
            timeout_ms: parse_timeout_ms(env_non_empty("BERRY_NOTIFY_TIMEOUT_MS")),
            turn_end: TurnEndMode::parse(env_non_empty("BERRY_NOTIFY_TURN_END").as_deref()),
        }
    }

    pub fn webhook_enabled(&self) -> bool {
        self.webhook_url.is_some()
    }

    /// Telegram needs both a bot token and a chat id.
    pub fn telegram_enabled(&self) -> bool {
        self.telegram_bot_token.is_some() && self.telegram_chat_id.is_some()
    }

    pub fn serverchan_enabled(&self) -> bool {
        self.serverchan_sendkey.is_some()
    }

    pub fn has_any_sink(&self) -> bool {
        self.webhook_enabled() || self.telegram_enabled() || self.serverchan_enabled()
    }

    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms)
    }
}

fn env_non_empty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn parse_timeout_ms(raw: Option<String>) -> u64 {
    raw.and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .unwrap_or(DEFAULT_NOTIFY_TIMEOUT_MS)
}

/// One outbound notification derived from a [`BerryEvent`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationMessage {
    pub kind: String,
    pub event_id: String,
    pub session_id: String,
    pub title: String,
    pub text: String,
    pub timestamp: i64,
}

fn or_dash(value: Option<&str>) -> &str {
    match value {
        Some(s) if !s.trim().is_empty() => s,
        _ => "-",
    }
}

/// Truncate `text` to at most `max_chars` Unicode scalar values. A truncated
/// string ends with a single `…` within the budget.
fn truncate_chars(text: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

/// Build the notification messages for one event under `turn_end`.
///
/// An empty result means the event does not notify (unsupported payload, or a
/// `turn.ended` suppressed by `turn_end`); callers must not consume dedup
/// state or send anything in that case.
pub fn build_messages_for(event: &BerryEvent, turn_end: TurnEndMode) -> Vec<NotificationMessage> {
    let (kind, title, text): (String, String, String) = match &event.payload {
        BerryEventPayload::PermissionRequested { request } => {
            let mut lines = vec![
                format!("toolCallId: {}", or_dash(request.tool_call_id.as_deref())),
                format!("kind: {}", or_dash(request.kind.as_deref())),
                format!("title: {}", or_dash(request.title.as_deref())),
            ];
            if let Some(description) = request
                .description
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                lines.push(format!("description: {description}"));
            }
            let options: Vec<String> = request
                .options
                .iter()
                .map(|opt| {
                    let name = opt.name.trim();
                    if name.is_empty() {
                        opt.option_id.trim().to_string()
                    } else {
                        name.to_string()
                    }
                })
                .filter(|name| !name.is_empty())
                .collect();
            if !options.is_empty() {
                lines.push(format!("options: {}", options.join(", ")));
            }
            let text = truncate_chars(&lines.join("\n"), MAX_TEXT_CHARS);
            (
                "permission.requested".to_string(),
                "Permission requested".to_string(),
                text,
            )
        }
        BerryEventPayload::QuestionRequested { question } => {
            let prompt = or_dash(question.prompt.as_deref());
            let fields = match &question.fields {
                Some(value) => serde_json::to_string(value).unwrap_or_else(|_| "-".to_string()),
                None => "-".to_string(),
            };
            let text = truncate_chars(
                &format!("prompt: {prompt}\nfields: {fields}"),
                MAX_TEXT_CHARS,
            );
            (
                "question.requested".to_string(),
                "Question".to_string(),
                text,
            )
        }
        BerryEventPayload::TurnEnded {
            outcome,
            stop_reason,
            error,
            ..
        } => {
            let should_notify = match turn_end {
                TurnEndMode::Off => false,
                TurnEndMode::All => true,
                TurnEndMode::Failed => outcome != "completed",
            };
            if !should_notify {
                return Vec::new();
            }
            let text = format!(
                "outcome: {outcome}\nstopReason: {}\nerror: {}\nturnId: {}",
                or_dash(stop_reason.as_deref()),
                or_dash(error.as_deref()),
                or_dash(event.turn_id.as_deref()),
            );
            let text = truncate_chars(&text, MAX_TEXT_CHARS);
            ("turn.ended".to_string(), format!("Turn {outcome}"), text)
        }
        _ => return Vec::new(),
    };
    vec![NotificationMessage {
        kind,
        event_id: event.event_id.clone(),
        session_id: event.session_id.clone(),
        title,
        text,
        timestamp: event.timestamp,
    }]
}

/// Fixed-capacity insertion-ordered set of recently notified event ids.
#[derive(Debug)]
pub struct BoundedSeen {
    capacity: usize,
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl BoundedSeen {
    pub fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            capacity,
            order: VecDeque::with_capacity(capacity.min(SEEN_CAPACITY)),
            set: HashSet::new(),
        }
    }

    /// Record `event_id`; returns `true` when it was newly inserted and `false`
    /// when it was already present (a duplicate).
    pub fn insert(&mut self, event_id: String) -> bool {
        if self.set.contains(&event_id) {
            return false;
        }
        while self.order.len() >= self.capacity {
            if let Some(oldest) = self.order.pop_front() {
                self.set.remove(&oldest);
            }
        }
        self.order.push_back(event_id.clone());
        self.set.insert(event_id);
        true
    }

    pub fn contains(&self, event_id: &str) -> bool {
        self.set.contains(event_id)
    }

    pub fn len(&self) -> usize {
        self.set.len()
    }

    pub fn is_empty(&self) -> bool {
        self.set.is_empty()
    }
}

/// Best-effort outbound notifier shared by the hub.
///
/// Two call paths exist:
/// - [`Notifier::notify_event`] runs the sinks inline and is awaited by tests
///   (and anyone who wants completion semantics);
/// - [`Notifier::notify_event_detached`] is the event-ingest path (M-13):
///   deduplicates synchronously against the bounded seen-set, then pushes the
///   prepared notification onto a bounded queue (`NOTIFY_QUEUE_CAPACITY`) that
///   a fixed pool of `NOTIFY_WORKERS` tasks drains. When the queue is full the
///   notification is dropped (never blocks, never spawns per event) and the
///   drop is counted ([`Notifier::dropped_count`]).
pub struct Notifier {
    client: reqwest::Client,
    config: NotifyConfig,
    seen: Mutex<BoundedSeen>,
    queue_tx: mpsc::Sender<NotificationMessage>,
    /// Receiver stolen exactly once when the worker pool starts; kept here so
    /// a `Notifier` constructed outside a tokio runtime can start lazily on the
    /// first detached notification.
    queue_rx: Mutex<Option<mpsc::Receiver<NotificationMessage>>>,
    workers_started: AtomicBool,
    dropped: AtomicU64,
}

/// Send one rendered notification to every configured sink concurrently.
async fn send_notification_message(
    client: &reqwest::Client,
    config: &NotifyConfig,
    message: &NotificationMessage,
) {
    tokio::join!(
        send_webhook(client, config, message),
        send_telegram(client, config, message),
        send_serverchan(client, config, message),
    );
}

impl Notifier {
    /// Build a notifier with the default bounded queue capacity. When a tokio
    /// runtime is current the fixed worker pool starts immediately; otherwise
    /// it starts lazily on the first detached notification.
    pub fn new(config: NotifyConfig) -> Self {
        Self::with_queue_capacity(config, NOTIFY_QUEUE_CAPACITY)
    }

    /// Build a notifier with a custom bounded queue capacity (tests use a
    /// small capacity to observe drop behaviour).
    pub fn with_queue_capacity(config: NotifyConfig, capacity: usize) -> Self {
        let client = reqwest::Client::builder()
            .timeout(config.timeout())
            .build()
            .unwrap_or_else(|err| {
                tracing::warn!(
                    error = %err.without_url(),
                    "failed to build notification HTTP client; falling back to default client"
                );
                reqwest::Client::new()
            });
        let (queue_tx, queue_rx) = mpsc::channel::<NotificationMessage>(capacity.max(1));
        let notifier = Self {
            client,
            config,
            seen: Mutex::new(BoundedSeen::new(SEEN_CAPACITY)),
            queue_tx,
            queue_rx: Mutex::new(Some(queue_rx)),
            workers_started: AtomicBool::new(false),
            dropped: AtomicU64::new(0),
        };
        notifier.ensure_workers_started();
        notifier
    }

    /// Start the fixed worker pool once, if a tokio runtime is available.
    /// Returns `false` when no workers are running (no runtime / no sink).
    fn ensure_workers_started(&self) -> bool {
        if self.workers_started.load(Ordering::Acquire) {
            return true;
        }
        if !self.config.has_any_sink() {
            return false;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return false;
        };
        let mut guard = self
            .queue_rx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(rx) = guard.take() else {
            drop(guard);
            self.workers_started.store(true, Ordering::Release);
            return true;
        };
        drop(guard);
        let rx = Arc::new(tokio::sync::Mutex::new(rx));
        for _ in 0..NOTIFY_WORKERS.max(1) {
            let rx = Arc::clone(&rx);
            let client = self.client.clone();
            let config = self.config.clone();
            handle.spawn(async move {
                loop {
                    let message = {
                        let mut guard = rx.lock().await;
                        guard.recv().await
                    };
                    let Some(message) = message else {
                        break;
                    };
                    send_notification_message(&client, &config, &message).await;
                }
            });
        }
        self.workers_started.store(true, Ordering::Release);
        true
    }

    /// Build a notifier only when at least one sink is configured.
    pub fn from_config(config: &NotifyConfig) -> Option<Self> {
        if config.has_any_sink() {
            Some(Self::new(config.clone()))
        } else {
            None
        }
    }

    pub fn config(&self) -> &NotifyConfig {
        &self.config
    }

    /// Number of detached notifications dropped because the bounded queue was
    /// full or no worker pool was available (M-13 observability / tests).
    pub fn dropped_count(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    pub fn build_messages(&self, event: &BerryEvent) -> Vec<NotificationMessage> {
        build_messages_for(event, self.config.turn_end)
    }

    /// Notify every configured sink for `event`, best-effort and awaited.
    ///
    /// Events that do not trigger (unsupported payload or suppressed
    /// `turn.ended`) and duplicate `eventId`s (deduplicated across all sinks)
    /// are skipped. Sink failures are logged and never returned; the three
    /// sinks are dispatched concurrently.
    pub async fn notify_event(&self, event: &BerryEvent) {
        if !self.config.has_any_sink() {
            return;
        }
        let messages = self.build_messages(event);
        if messages.is_empty() {
            return;
        }
        {
            let mut seen = self
                .seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !seen.insert(event.event_id.clone()) {
                tracing::debug!(
                    event_id = %event.event_id,
                    "notification skipped: duplicate event id"
                );
                return;
            }
        }
        for message in &messages {
            send_notification_message(&self.client, &self.config, message).await;
        }
    }

    /// Non-blocking trigger for event-handling paths (M-13).
    ///
    /// Deduplicates synchronously first (`BoundedSeen` check + insert), then
    /// enqueues the rendered notification on the bounded worker queue with
    /// `try_send`. A full queue drops the notification and logs a warning
    /// (counted in [`Notifier::dropped_count`]); it never spawns per event and
    /// never blocks the caller.
    pub fn notify_event_detached(&self, event: &BerryEvent) {
        if !self.config.has_any_sink() {
            return;
        }
        let messages = self.build_messages(event);
        if messages.is_empty() {
            return;
        }
        {
            let mut seen = self
                .seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !seen.insert(event.event_id.clone()) {
                tracing::debug!(
                    event_id = %event.event_id,
                    "notification skipped: duplicate event id"
                );
                return;
            }
        }
        if !self.ensure_workers_started() {
            self.dropped
                .fetch_add(messages.len() as u64, Ordering::Relaxed);
            tracing::warn!(
                event_id = %event.event_id,
                "no tokio runtime available for notification workers; notification dropped"
            );
            return;
        }
        for message in &messages {
            match self.queue_tx.try_send(message.clone()) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(_)) => {
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(
                        event_id = %message.event_id,
                        kind = %message.kind,
                        "notification queue full; notification dropped"
                    );
                }
                Err(mpsc::error::TrySendError::Closed(_)) => {
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                    tracing::warn!(
                        event_id = %message.event_id,
                        kind = %message.kind,
                        "notification worker pool stopped; notification dropped"
                    );
                }
            }
        }
    }
}

async fn send_webhook(
    client: &reqwest::Client,
    config: &NotifyConfig,
    message: &NotificationMessage,
) {
    let Some(url) = config.webhook_url.as_deref() else {
        return;
    };
    let payload = json!({
        "kind": &message.kind,
        "eventId": &message.event_id,
        "sessionId": &message.session_id,
        "title": &message.title,
        "text": &message.text,
        "timestamp": message.timestamp,
        "source": "berry-hub",
    });
    match client.post(url).json(&payload).send().await {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            tracing::warn!(
                sink = "webhook",
                event_id = %message.event_id,
                status = resp.status().as_u16(),
                "notification sink returned non-2xx"
            );
        }
        Err(err) => {
            tracing::warn!(
                sink = "webhook",
                event_id = %message.event_id,
                error = %err.without_url(),
                "notification request failed"
            );
        }
    }
}

async fn send_telegram(
    client: &reqwest::Client,
    config: &NotifyConfig,
    message: &NotificationMessage,
) {
    let (Some(token), Some(chat_id)) = (
        config.telegram_bot_token.as_deref(),
        config.telegram_chat_id.as_deref(),
    ) else {
        return;
    };
    let url = format!(
        "{}/bot{}/sendMessage",
        config.telegram_api_base.trim_end_matches('/'),
        token
    );
    let body = json!({
        "chat_id": telegram_chat_id_value(chat_id),
        "text": format!("[{}] {}\n{}", message.kind, message.title, message.text),
    });
    match client.post(&url).json(&body).send().await {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            tracing::warn!(
                sink = "telegram",
                event_id = %message.event_id,
                status = resp.status().as_u16(),
                "notification sink returned non-2xx"
            );
        }
        Err(err) => {
            tracing::warn!(
                sink = "telegram",
                event_id = %message.event_id,
                error = %err.without_url(),
                "notification request failed"
            );
        }
    }
}

async fn send_serverchan(
    client: &reqwest::Client,
    config: &NotifyConfig,
    message: &NotificationMessage,
) {
    let Some(sendkey) = config.serverchan_sendkey.as_deref() else {
        return;
    };
    let url = format!(
        "{}/{}.send",
        config.serverchan_api_base.trim_end_matches('/'),
        sendkey
    );
    // The legacy TS channel used form-urlencoded; ServerChan accepts both
    // JSON and form. We send JSON for consistency with the other sinks.
    let body = json!({
        "title": format!("[{}] {}", message.kind, message.title),
        "desp": &message.text,
    });
    match client.post(&url).json(&body).send().await {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            tracing::warn!(
                sink = "serverchan",
                event_id = %message.event_id,
                status = resp.status().as_u16(),
                "notification sink returned non-2xx"
            );
        }
        Err(err) => {
            tracing::warn!(
                sink = "serverchan",
                event_id = %message.event_id,
                error = %err.without_url(),
                "notification request failed"
            );
        }
    }
}

/// Telegram accepts a numeric chat id as a JSON number and handles such as
/// `@channel` as strings: numeric values are sent as numbers, everything else
/// as a string.
fn telegram_chat_id_value(raw: &str) -> Value {
    let trimmed = raw.trim();
    match trimmed.parse::<i64>() {
        Ok(numeric) => Value::from(numeric),
        Err(_) => Value::from(trimmed.to_string()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::State as AxumState;
    use axum::http::{HeaderMap, Method, StatusCode, Uri};
    use axum::response::{IntoResponse, Response};
    use berry_protocol::{
        Channel, PermissionOption, PermissionRequestRecord, QuestionRecord, StreamRef,
    };

    #[derive(Debug, Clone)]
    struct CapturedRequest {
        method: String,
        path: String,
        content_type: Option<String>,
        body: Vec<u8>,
    }

    impl CapturedRequest {
        fn json(&self) -> Value {
            serde_json::from_slice(&self.body).unwrap_or_else(|err| {
                panic!(
                    "request body is not JSON ({err}): {}",
                    String::from_utf8_lossy(&self.body)
                )
            })
        }
    }

    #[derive(Clone)]
    struct FakeState {
        requests: Arc<Mutex<Vec<CapturedRequest>>>,
        status: u16,
        delay_ms: u64,
    }

    async fn fake_handler(
        AxumState(state): AxumState<FakeState>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        if state.delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(state.delay_ms)).await;
        }
        let content_type = headers
            .get(axum::http::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_string);
        state
            .requests
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(CapturedRequest {
                method: method.as_str().to_string(),
                path: uri.path().to_string(),
                content_type,
                body: body.to_vec(),
            });
        let status =
            StatusCode::from_u16(state.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status, "ok").into_response()
    }

    /// Local fake HTTP sink capturing every request (any method, any path).
    struct FakeServer {
        base: String,
        requests: Arc<Mutex<Vec<CapturedRequest>>>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl FakeServer {
        async fn start() -> Self {
            Self::start_with(200, 0).await
        }

        async fn start_with(status: u16, delay_ms: u64) -> Self {
            let requests = Arc::new(Mutex::new(Vec::new()));
            let state = FakeState {
                requests: Arc::clone(&requests),
                status,
                delay_ms,
            };
            let app = Router::new().fallback(fake_handler).with_state(state);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                .await
                .expect("bind fake sink");
            let addr = listener.local_addr().expect("fake sink addr");
            let handle = tokio::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            Self {
                base: format!("http://{addr}"),
                requests,
                handle,
            }
        }

        fn requests(&self) -> Vec<CapturedRequest> {
            self.requests
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .clone()
        }
    }

    impl Drop for FakeServer {
        fn drop(&mut self) {
            self.handle.abort();
        }
    }

    fn permission_event(event_id: &str) -> BerryEvent {
        let mut event = BerryEvent::new(
            event_id,
            "sess-1",
            Channel::State,
            BerryEventPayload::PermissionRequested {
                request: PermissionRequestRecord {
                    request_id: "perm-1".into(),
                    tool_call_id: Some("call-42".into()),
                    kind: Some("approval".into()),
                    title: Some("Run shell command".into()),
                    description: Some("ls -la".into()),
                    options: vec![
                        PermissionOption {
                            option_id: "allow_once".into(),
                            name: "Allow once".into(),
                            kind: "allow_once".into(),
                        },
                        PermissionOption {
                            option_id: "reject_once".into(),
                            name: "Reject once".into(),
                            kind: "reject_once".into(),
                        },
                    ],
                    ..Default::default()
                },
            },
        );
        event.timestamp = 1_700_000_000_000;
        event
    }

    fn question_event(event_id: &str) -> BerryEvent {
        BerryEvent::new(
            event_id,
            "sess-1",
            Channel::State,
            BerryEventPayload::QuestionRequested {
                question: QuestionRecord {
                    request_id: "q-1".into(),
                    prompt: Some("Which environment?".into()),
                    fields: Some(json!({
                        "properties": {"env": {"type": "string"}},
                        "type": "object",
                    })),
                    ..Default::default()
                },
            },
        )
    }

    fn turn_ended_event(event_id: &str, outcome: &str) -> BerryEvent {
        let mut event = BerryEvent::new(
            event_id,
            "sess-1",
            Channel::State,
            BerryEventPayload::TurnEnded {
                outcome: outcome.into(),
                stop_reason: Some("end_turn".into()),
                num_turns: Some(3),
                duration_ms: Some(1234),
                error: if outcome == "failed" {
                    Some("boom".into())
                } else {
                    None
                },
            },
        );
        event.turn_id = Some("turn-9".into());
        event
    }

    fn delta_event(event_id: &str) -> BerryEvent {
        BerryEvent::new(
            event_id,
            "sess-1",
            Channel::Transcript,
            BerryEventPayload::MessageDelta {
                stream: StreamRef::text("s1"),
                offset: 0,
                delta: "hello".into(),
                revision: None,
            },
        )
    }

    fn webhook_config(url: &str) -> NotifyConfig {
        NotifyConfig {
            webhook_url: Some(url.to_string()),
            ..NotifyConfig::default()
        }
    }

    fn all_sinks_config(webhook: &str, shared_base: &str) -> NotifyConfig {
        NotifyConfig {
            webhook_url: Some(webhook.to_string()),
            telegram_bot_token: Some("TG_TOKEN".into()),
            telegram_chat_id: Some("420148623".into()),
            telegram_api_base: shared_base.to_string(),
            serverchan_sendkey: Some("SCKEY".into()),
            serverchan_api_base: shared_base.to_string(),
            timeout_ms: 2000,
            turn_end: TurnEndMode::Failed,
        }
    }

    // ---- sinks -----------------------------------------------------------

    #[tokio::test]
    async fn webhook_sends_expected_json() {
        let fake = FakeServer::start().await;
        let url = format!("{}/hook", fake.base);
        let notifier = Notifier::new(webhook_config(&url));

        notifier
            .notify_event(&permission_event("evt-webhook"))
            .await;

        let requests = fake.requests();
        assert_eq!(requests.len(), 1);
        let req = &requests[0];
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/hook");
        assert!(
            req.content_type
                .as_deref()
                .unwrap_or("")
                .to_ascii_lowercase()
                .starts_with("application/json"),
            "content-type: {:?}",
            req.content_type
        );
        let body = req.json();
        assert_eq!(body["kind"], "permission.requested");
        assert_eq!(body["eventId"], "evt-webhook");
        assert_eq!(body["sessionId"], "sess-1");
        assert_eq!(body["title"], "Permission requested");
        assert_eq!(body["timestamp"], 1_700_000_000_000i64);
        assert_eq!(body["source"], "berry-hub");
        let text = body["text"].as_str().expect("text string");
        assert!(text.contains("call-42"), "text missing toolCallId: {text}");
        assert!(
            text.contains("Run shell command"),
            "text missing title: {text}"
        );
        assert!(text.contains("approval"), "text missing kind: {text}");
        assert!(
            text.contains("Allow once"),
            "text missing option name: {text}"
        );
        assert!(
            text.contains("Reject once"),
            "text missing option name: {text}"
        );
        assert!(text.chars().count() <= MAX_TEXT_CHARS);
    }

    #[tokio::test]
    async fn telegram_sends_expected_path_and_body() {
        let fake = FakeServer::start().await;
        let config = NotifyConfig {
            telegram_bot_token: Some("TG_TOKEN".into()),
            telegram_chat_id: Some("420148623".into()),
            telegram_api_base: fake.base.clone(),
            ..NotifyConfig::default()
        };
        let notifier = Notifier::new(config);

        notifier.notify_event(&question_event("evt-tg")).await;

        let requests = fake.requests();
        assert_eq!(requests.len(), 1);
        let req = &requests[0];
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/botTG_TOKEN/sendMessage");
        let body = req.json();
        assert_eq!(
            body["chat_id"].as_i64(),
            Some(420148623),
            "numeric chat id must be sent as a JSON number"
        );
        let text = body["text"].as_str().expect("text string");
        assert!(
            text.starts_with("[question.requested] Question\n"),
            "text: {text}"
        );
        assert!(text.contains("Which environment?"), "text: {text}");
        assert!(text.contains("fields:"), "text: {text}");
        assert!(text.contains("properties"), "text: {text}");
    }

    #[test]
    fn telegram_chat_id_is_number_only_when_numeric() {
        assert_eq!(telegram_chat_id_value("420148623"), json!(420148623));
        assert_eq!(
            telegram_chat_id_value(" -1001234567890 "),
            json!(-1001234567890i64)
        );
        assert_eq!(
            telegram_chat_id_value("@berry_channel"),
            json!("@berry_channel")
        );
        assert_eq!(
            telegram_chat_id_value("not-a-number"),
            json!("not-a-number")
        );
    }

    #[tokio::test]
    async fn serverchan_sends_expected_path_and_body() {
        let fake = FakeServer::start().await;
        let config = NotifyConfig {
            serverchan_sendkey: Some("SCKEY".into()),
            serverchan_api_base: fake.base.clone(),
            ..NotifyConfig::default()
        };
        let notifier = Notifier::new(config);

        notifier
            .notify_event(&turn_ended_event("evt-sc", "failed"))
            .await;

        let requests = fake.requests();
        assert_eq!(requests.len(), 1);
        let req = &requests[0];
        assert_eq!(req.method, "POST");
        assert_eq!(req.path, "/SCKEY.send");
        let body = req.json();
        assert_eq!(body["title"], "[turn.ended] Turn failed");
        let desp = body["desp"].as_str().expect("desp string");
        assert!(desp.contains("outcome: failed"), "desp: {desp}");
        assert!(desp.contains("stopReason: end_turn"), "desp: {desp}");
        assert!(desp.contains("error: boom"), "desp: {desp}");
        assert!(desp.contains("turnId: turn-9"), "desp: {desp}");
    }

    #[tokio::test]
    async fn no_sink_or_missing_credentials_is_noop() {
        let fake = FakeServer::start().await;
        assert!(Notifier::from_config(&NotifyConfig::default()).is_none());
        assert!(Notifier::from_config(&webhook_config("http://example.invalid")).is_some());

        // Telegram needs both token and chat id.
        let token_only = NotifyConfig {
            telegram_bot_token: Some("TG_TOKEN".into()),
            telegram_api_base: fake.base.clone(),
            ..NotifyConfig::default()
        };
        assert!(!token_only.has_any_sink());
        assert!(!token_only.telegram_enabled());
        assert!(Notifier::from_config(&token_only).is_none());

        let chat_only = NotifyConfig {
            telegram_chat_id: Some("420148623".into()),
            telegram_api_base: fake.base.clone(),
            ..NotifyConfig::default()
        };
        assert!(!chat_only.has_any_sink());
        assert!(Notifier::from_config(&chat_only).is_none());

        // A Notifier built with no sinks (or missing credentials) sends nothing.
        let notifier = Notifier::new(NotifyConfig {
            telegram_api_base: fake.base.clone(),
            ..NotifyConfig::default()
        });
        notifier.notify_event(&permission_event("evt-none")).await;
        let partial = Notifier::new(token_only);
        partial.notify_event(&permission_event("evt-partial")).await;
        assert!(fake.requests().is_empty());
    }

    // ---- trigger matrix --------------------------------------------------

    #[test]
    fn permission_and_question_always_notify_other_payloads_do_not() {
        let permission = build_messages_for(&permission_event("e1"), TurnEndMode::Failed);
        assert_eq!(permission.len(), 1);
        assert_eq!(permission[0].kind, "permission.requested");
        assert_eq!(permission[0].title, "Permission requested");
        assert_eq!(permission[0].event_id, "e1");
        assert_eq!(permission[0].session_id, "sess-1");

        let question = build_messages_for(&question_event("e2"), TurnEndMode::Failed);
        assert_eq!(question.len(), 1);
        assert_eq!(question[0].kind, "question.requested");
        assert_eq!(question[0].title, "Question");
        assert!(question[0].text.contains("prompt: Which environment?"));
        assert!(question[0].text.contains("fields:"));

        // Even with turn_end=off, permission/question still notify (the env
        // only governs turn.ended).
        let permission_off = build_messages_for(&permission_event("e3"), TurnEndMode::Off);
        assert_eq!(permission_off.len(), 1);

        for event in [
            delta_event("e4"),
            BerryEvent::new(
                "e5",
                "sess-1",
                Channel::State,
                BerryEventPayload::TurnStarted {
                    trigger: None,
                    started_modes: None,
                    model: None,
                    attempt: None,
                },
            ),
            BerryEvent::new(
                "e6",
                "sess-1",
                Channel::State,
                BerryEventPayload::PermissionResolved {
                    request_id: "perm-1".into(),
                    option_id: Some("allow_once".into()),
                    outcome: "selected".into(),
                    resolved_by: None,
                },
            ),
            BerryEvent::new(
                "e7",
                "sess-1",
                Channel::Control,
                BerryEventPayload::PromptCancelled {
                    client_message_id: None,
                    local_id: None,
                    reason: Some("cancelled".into()),
                },
            ),
        ] {
            assert!(
                build_messages_for(&event, TurnEndMode::All).is_empty(),
                "payload {} must not notify",
                event.event_type()
            );
        }
    }

    #[test]
    fn turn_ended_trigger_modes() {
        // Default `failed` mode.
        assert!(
            build_messages_for(&turn_ended_event("t1", "completed"), TurnEndMode::Failed)
                .is_empty()
        );
        let failed = build_messages_for(&turn_ended_event("t2", "failed"), TurnEndMode::Failed);
        assert_eq!(failed.len(), 1);
        assert_eq!(failed[0].kind, "turn.ended");
        assert_eq!(failed[0].title, "Turn failed");
        assert_eq!(
            failed[0].text,
            "outcome: failed\nstopReason: end_turn\nerror: boom\nturnId: turn-9"
        );
        let cancelled =
            build_messages_for(&turn_ended_event("t3", "cancelled"), TurnEndMode::Failed);
        assert_eq!(cancelled.len(), 1);
        assert_eq!(cancelled[0].title, "Turn cancelled");

        // `all` mode also notifies completed turns.
        let completed_all =
            build_messages_for(&turn_ended_event("t4", "completed"), TurnEndMode::All);
        assert_eq!(completed_all.len(), 1);
        assert_eq!(completed_all[0].title, "Turn completed");
        assert!(completed_all[0].text.contains("outcome: completed"));

        // `off` mode suppresses every turn.ended outcome.
        for outcome in ["completed", "failed", "cancelled"] {
            assert!(
                build_messages_for(&turn_ended_event("t5", outcome), TurnEndMode::Off).is_empty(),
                "off mode must suppress {outcome}"
            );
        }
    }

    #[test]
    fn long_text_is_truncated_to_limit() {
        let mut event = question_event("long");
        if let BerryEventPayload::QuestionRequested { question } = &mut event.payload {
            question.prompt = Some("p".repeat(5000));
        }
        let messages = build_messages_for(&event, TurnEndMode::Failed);
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].text.chars().count(), MAX_TEXT_CHARS);
        assert!(messages[0].text.ends_with('…'));
    }

    // ---- dedup -----------------------------------------------------------

    #[tokio::test]
    async fn dedup_same_event_id_across_all_sinks() {
        let fake = FakeServer::start().await;
        let config = all_sinks_config(&format!("{}/hook", fake.base), &fake.base);
        assert_eq!(SEEN_CAPACITY, 1024);
        let notifier = Notifier::new(config);

        // First delivery fans out to all three sinks exactly once each.
        let event = permission_event("evt-dup");
        notifier.notify_event(&event).await;
        let requests = fake.requests();
        assert_eq!(requests.len(), 3, "one request per sink: {requests:?}");
        for path in ["/hook", "/botTG_TOKEN/sendMessage", "/SCKEY.send"] {
            assert_eq!(
                requests.iter().filter(|r| r.path == path).count(),
                1,
                "path {path} should be hit once"
            );
        }

        // Re-delivering the same eventId must not reach any sink again.
        notifier.notify_event(&event).await;
        assert_eq!(fake.requests().len(), 3);

        // Non-triggering events never consume dedup state nor send.
        notifier.notify_event(&delta_event("evt-delta")).await;
        assert_eq!(fake.requests().len(), 3);

        // A different eventId is delivered normally.
        notifier.notify_event(&permission_event("evt-other")).await;
        let requests = fake.requests();
        assert_eq!(requests.len(), 6);
        for path in ["/hook", "/botTG_TOKEN/sendMessage", "/SCKEY.send"] {
            assert_eq!(
                requests.iter().filter(|r| r.path == path).count(),
                2,
                "path {path} should be hit twice"
            );
        }
    }

    #[test]
    fn bounded_seen_evicts_oldest() {
        let mut seen = BoundedSeen::new(2);
        assert!(seen.is_empty());
        assert!(seen.insert("a".into()));
        assert!(!seen.insert("a".into()), "duplicate returns false");
        assert!(seen.insert("b".into()));
        assert_eq!(seen.len(), 2);
        assert!(seen.insert("c".into()));
        assert_eq!(seen.len(), 2);
        assert!(!seen.contains("a"), "oldest entry evicted");
        assert!(seen.contains("b"));
        assert!(seen.contains("c"));
    }

    // ---- fault isolation / timeout --------------------------------------

    #[tokio::test]
    async fn failing_webhook_does_not_block_other_sinks() {
        // Case 1: webhook returns HTTP 500.
        let failing = FakeServer::start_with(500, 0).await;
        let good = FakeServer::start().await;
        let notifier = Notifier::new(all_sinks_config(
            &format!("{}/hook", failing.base),
            &good.base,
        ));
        tokio::time::timeout(
            Duration::from_secs(3),
            notifier.notify_event(&permission_event("evt-500")),
        )
        .await
        .expect("notify_event must not hang on a 500");
        assert_eq!(failing.requests().len(), 1);
        let good_requests = good.requests();
        assert_eq!(
            good_requests.len(),
            2,
            "telegram + serverchan both delivered"
        );
        assert!(
            good_requests
                .iter()
                .any(|r| r.path == "/botTG_TOKEN/sendMessage")
        );
        assert!(good_requests.iter().any(|r| r.path == "/SCKEY.send"));

        // Case 2: webhook points at a closed port (connection refused).
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind closed-port probe");
        let closed_addr = listener.local_addr().expect("closed port addr");
        drop(listener);
        let mut config = all_sinks_config(&format!("http://{closed_addr}/hook"), &good.base);
        config.timeout_ms = 500;
        let notifier = Notifier::new(config);
        tokio::time::timeout(
            Duration::from_secs(3),
            notifier.notify_event(&permission_event("evt-refused")),
        )
        .await
        .expect("notify_event must not hang on a refused connection");
        assert_eq!(
            good.requests().len(),
            4,
            "both good sinks got the second event"
        );
    }

    #[tokio::test]
    async fn timeout_returns_quickly_when_sink_is_slow() {
        let slow = FakeServer::start_with(200, 3000).await;
        let config = NotifyConfig {
            timeout_ms: 100,
            ..webhook_config(&format!("{}/hook", slow.base))
        };
        let notifier = Notifier::new(config);

        let started = Instant::now();
        tokio::time::timeout(
            Duration::from_secs(2),
            notifier.notify_event(&permission_event("evt-slow")),
        )
        .await
        .expect("notify_event must honor BERRY_NOTIFY_TIMEOUT_MS");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(1500),
            "slow sink should timeout quickly, took {elapsed:?}"
        );
    }

    // ---- config parsing --------------------------------------------------

    #[test]
    fn config_parsing_defaults() {
        let default = NotifyConfig::default();
        assert_eq!(default.telegram_api_base, "https://api.telegram.org");
        assert_eq!(default.serverchan_api_base, "https://sctapi.ftqq.com");
        assert_eq!(default.timeout_ms, 5000);
        assert_eq!(default.turn_end, TurnEndMode::Failed);
        assert!(!default.has_any_sink());
        assert!(!default.webhook_enabled());
        assert!(!default.telegram_enabled());
        assert!(!default.serverchan_enabled());

        assert_eq!(parse_timeout_ms(None), 5000);
        assert_eq!(parse_timeout_ms(Some("".into())), 5000);
        assert_eq!(parse_timeout_ms(Some("   ".into())), 5000);
        assert_eq!(parse_timeout_ms(Some("abc".into())), 5000);
        assert_eq!(parse_timeout_ms(Some("0".into())), 5000);
        assert_eq!(parse_timeout_ms(Some(" 250 ".into())), 250);

        assert_eq!(TurnEndMode::parse(None), TurnEndMode::Failed);
        assert_eq!(TurnEndMode::parse(Some("")), TurnEndMode::Failed);
        assert_eq!(TurnEndMode::parse(Some("failed")), TurnEndMode::Failed);
        assert_eq!(TurnEndMode::parse(Some("FAILED")), TurnEndMode::Failed);
        assert_eq!(TurnEndMode::parse(Some("all")), TurnEndMode::All);
        assert_eq!(TurnEndMode::parse(Some(" ALL ")), TurnEndMode::All);
        assert_eq!(TurnEndMode::parse(Some("off")), TurnEndMode::Off);
        assert_eq!(TurnEndMode::parse(Some("bogus")), TurnEndMode::Failed);
        assert_eq!(TurnEndMode::Failed.as_str(), "failed");
        assert_eq!(TurnEndMode::All.as_str(), "all");
        assert_eq!(TurnEndMode::Off.as_str(), "off");
    }

    #[test]
    fn debug_redacts_tokens() {
        let config = NotifyConfig {
            webhook_url: Some("https://hook.example/secret-path".into()),
            telegram_bot_token: Some("TG-SECRET-TOKEN".into()),
            telegram_chat_id: Some("420148623".into()),
            serverchan_sendkey: Some("SC-SECRET-KEY".into()),
            ..NotifyConfig::default()
        };
        let debug = format!("{config:?}");
        assert!(!debug.contains("TG-SECRET-TOKEN"), "{debug}");
        assert!(!debug.contains("SC-SECRET-KEY"), "{debug}");
        assert!(!debug.contains("secret-path"), "{debug}");
        assert!(debug.contains("<redacted>"), "{debug}");
    }

    // ---- M-13: bounded queue / detached path -----------------------------

    #[tokio::test]
    async fn detached_queue_is_bounded_drops_when_full_without_blocking() {
        let slow = FakeServer::start_with(200, 500).await;
        let config = NotifyConfig {
            timeout_ms: 2000,
            ..webhook_config(&format!("{}/hook", slow.base))
        };
        let notifier = Notifier::with_queue_capacity(config, 1);
        let started = Instant::now();
        for i in 0..20 {
            notifier.notify_event_detached(&permission_event(&format!("evt-flood-{i}")));
        }
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(200),
            "detached trigger must never block on a full queue: {elapsed:?}"
        );
        // At most NOTIFY_WORKERS messages in flight + 1 queued can be accepted.
        let max_accepted = (NOTIFY_WORKERS + 1) as u64;
        let dropped = notifier.dropped_count();
        assert!(
            dropped >= 20 - max_accepted,
            "expected overflow drops, got {dropped} (accepted at most {max_accepted})"
        );
        assert!(dropped <= 20, "dropped {dropped} > sent 20");
    }

    #[tokio::test]
    async fn detached_dedupes_before_enqueue() {
        let fake = FakeServer::start().await;
        let notifier = Notifier::new(webhook_config(&format!("{}/hook", fake.base)));
        let event = permission_event("evt-detached-dup");
        for _ in 0..5 {
            notifier.notify_event_detached(&event);
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        while fake.requests().is_empty() {
            assert!(Instant::now() < deadline, "notification never delivered");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert_eq!(
            fake.requests().len(),
            1,
            "duplicate detached events must not be enqueued twice"
        );
        assert_eq!(notifier.dropped_count(), 0);

        // Non-triggering events never consume seen state or enqueue.
        notifier.notify_event_detached(&delta_event("evt-detached-delta"));
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(fake.requests().len(), 1);
        assert_eq!(notifier.dropped_count(), 0);
    }
}
