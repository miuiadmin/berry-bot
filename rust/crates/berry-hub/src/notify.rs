//! Outbound event notifications (webhook / Telegram / ServerChan).
//!
//! Notifications are strictly outbound HTTP calls made by the hub on selected
//! events (permission requests, questions, and optionally `turn.ended`), and on
//! the hub's own alerts (`alerts.rs`, to every sink but ServerChan). They are
//! best-effort: failures are logged at `warn` and never affect event
//! persistence or broadcasting. No protocol frame is involved, and the only
//! stored state is the ServerChan day's count, which must outlive a hub
//! process (`restore_serverchan_budget`, an internal `hub_settings` row).
//!
//! Two facts about the network and the quota shape this module (2026-12-28):
//!
//! - The Bot API is unreachable from the hub's host. When the hub's own call
//!   gets no answer, an online machine makes the same call for it
//!   ([`crate::relay::http_via_machine`], the path Web Push takes).
//! - ServerChan's free tier is five pushes a day per SendKey, and the host's
//!   outage alert sends through the same key. The hub keeps to its daily cap,
//!   and when ServerChan itself refuses a push for the day's quota being spent
//!   it tries nothing more that day.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use berry_protocol::{BerryEvent, BerryEventPayload};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};

use crate::auth::require_admin;
use crate::error::ApiError;
use crate::http::require_client;
use crate::state::AppState;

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
/// ServerChan's quota resets on Beijing time (UTC+8).
const SERVERCHAN_DAY_OFFSET_MS: i64 = 8 * 60 * 60 * 1000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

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

/// Which sinks one message goes to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sinks {
    /// Every sink that is configured.
    All,
    /// Every sink but ServerChan: an alert the hub raises about itself leaves
    /// that day's pushes to the host's outage alert, which shares the SendKey.
    NoServerChan,
}

/// What became of a sink's attempt to carry one message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SinkOutcome {
    /// The sink took it.
    Taken,
    /// The sink answered and would not take it (a bad key, a spent quota, a 4xx).
    Refused,
    /// The request itself failed (no answer, a 5xx).
    Failed,
    /// Not tried: the day's cap or quota leaves this one to the outage alert.
    Held,
}

/// A sink's tally since the hub started. Whether a channel ever worked is read
/// here, not searched for in the log.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SinkTally {
    pub taken: u32,
    pub refused: u32,
    pub failed: u32,
    pub held: u32,
    /// `taken` | `refused` | `failed` | `held` — the last attempt's outcome.
    pub last: Option<&'static str>,
    /// When the last attempt was made (epoch ms).
    pub last_at: Option<i64>,
}

impl SinkTally {
    fn note(&mut self, outcome: SinkOutcome, now_ms: i64) {
        let (count, name) = match outcome {
            SinkOutcome::Taken => (&mut self.taken, "taken"),
            SinkOutcome::Refused => (&mut self.refused, "refused"),
            SinkOutcome::Failed => (&mut self.failed, "failed"),
            SinkOutcome::Held => (&mut self.held, "held"),
        };
        *count = count.saturating_add(1);
        self.last = Some(name);
        self.last_at = Some(now_ms);
    }
}

/// One sink as `GET /api/v1/notify/status` shows it: whether it is configured
/// (never how — no key is named), and its tally.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SinkStatus {
    pub configured: bool,
    #[serde(flatten)]
    pub tally: SinkTally,
}

/// ServerChan's status: the sink, and today's part of its quota.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerChanStatus {
    #[serde(flatten)]
    pub sink: SinkStatus,
    /// Pushes a day the hub may make; 0 = no cap.
    pub daily_cap: u32,
    pub taken_today: u32,
    /// `cap` | `quota` once no more push can be made today.
    pub stopped_by: Option<&'static str>,
}

/// The three sinks together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SinkStatuses {
    pub webhook: SinkStatus,
    pub telegram: SinkStatus,
    pub serverchan: ServerChanStatus,
}

/// `GET /api/v1/notify/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotifyStatus {
    /// `failed` | `all` | `off` — whether a turn that did not complete is told of.
    pub turn_end: &'static str,
    pub webhook: SinkStatus,
    pub telegram: SinkStatus,
    pub server_chan: ServerChanStatus,
    pub web_push: crate::push::WebPushStatus,
}

const WEBHOOK: usize = 0;
const TELEGRAM: usize = 1;
const SERVERCHAN: usize = 2;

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
    /// `BERRY_SERVERCHAN_DAILY_CAP`: pushes the hub may send to ServerChan per
    /// day; 0 (the default) is no cap.
    pub serverchan_daily_cap: u32,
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
            serverchan_daily_cap: 0,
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
            .field("serverchan_daily_cap", &self.serverchan_daily_cap)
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
        let serverchan_sendkey = env_non_empty("BERRY_SERVERCHAN_SENDKEY");
        let serverchan_daily_cap = parse_serverchan_daily_cap(
            env_non_empty("BERRY_SERVERCHAN_DAILY_CAP"),
            serverchan_sendkey.is_some(),
        );
        Self {
            webhook_url: env_non_empty("BERRY_NOTIFY_WEBHOOK_URL"),
            telegram_bot_token: env_non_empty("BERRY_TELEGRAM_BOT_TOKEN"),
            telegram_chat_id: env_non_empty("BERRY_TELEGRAM_CHAT_ID"),
            telegram_api_base,
            serverchan_sendkey,
            serverchan_api_base,
            serverchan_daily_cap,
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

    /// Whether anything is configured among the sinks in `sinks`.
    pub fn has_sink(&self, sinks: Sinks) -> bool {
        self.webhook_enabled()
            || self.telegram_enabled()
            || (sinks == Sinks::All && self.serverchan_enabled())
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

/// Safe default daily cap when `BERRY_SERVERCHAN_SENDKEY` is set without an
/// explicit `BERRY_SERVERCHAN_DAILY_CAP`: leaves quota for host outage alerts
/// on the 5/day free tier (D1 / owner-5).
const DEFAULT_SERVERCHAN_DAILY_CAP: u32 = 2;

fn parse_serverchan_daily_cap(raw: Option<String>, sendkey_configured: bool) -> u32 {
    match raw.and_then(|v| v.trim().parse::<u32>().ok()) {
        Some(cap) => cap,
        None if sendkey_configured => DEFAULT_SERVERCHAN_DAILY_CAP,
        None => 0,
    }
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
    queue_tx: mpsc::Sender<(NotificationMessage, Sinks)>,
    /// Receiver stolen exactly once when the worker pool starts; kept here so
    /// a `Notifier` constructed outside a tokio runtime can start lazily on the
    /// first detached notification.
    queue_rx: Mutex<Option<mpsc::Receiver<(NotificationMessage, Sinks)>>>,
    workers_started: AtomicBool,
    dropped: AtomicU64,
    serverchan_budget: Arc<DailyBudget>,
    /// The hub, for the calls a machine makes for it; attached once the hub
    /// state exists ([`Notifier::attach_hub`]) — a copy of it without its
    /// notifier, so the two do not keep each other alive.
    hub: Arc<Mutex<Option<AppState>>>,
    /// What each sink did, for `GET /api/v1/notify/status`.
    tallies: Arc<Mutex<[SinkTally; 3]>>,
}

/// Where the ServerChan day's count is kept across hub restarts: a row of
/// `hub_settings` under the `internal.` prefix, which the settings API
/// neither lists nor validates.
pub const SERVERCHAN_BUDGET_SETTING_KEY: &str = "internal.notify.serverchanBudget";

/// A day of the ServerChan budget as it is written down — the memory of
/// today, for the hub process that comes next.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BudgetState {
    /// The day as [`serverchan_day`] numbers it.
    pub day: i64,
    /// Pushes taken that day.
    pub taken: u32,
    /// Whether ServerChan refused the rest of that day.
    pub refused: bool,
}

/// How many pushes the hub may send to ServerChan today.
///
/// ServerChan's free tier allows five pushes a day per SendKey, and the hub
/// host's outage alert (`rust/deploy/scripts/host/hub-alert.sh`) sends through
/// the same SendKey: a day of permission requests from the hub would leave an
/// outage with no channel. So the hub stops at its cap and leaves the rest of
/// the day to the alert. The day rolls over on Beijing time, which is when
/// ServerChan resets its count. When ServerChan itself refuses a push for the
/// day's quota being spent (`code 40001`), the rest of that day is not tried
/// either: each attempt was one more refused request in the log.
#[derive(Debug)]
struct DailyBudget {
    cap: u32,
    /// `(day, taken)` — the day as [`serverchan_day`] numbers it.
    state: Mutex<(i64, u32)>,
    /// The day ServerChan refused for the spent quota (0 = no day).
    refused_day: AtomicI64,
    /// The standstill last said in the log, `(day, cause)`, so that it is said
    /// once a day and not with every notification.
    announced: Mutex<(i64, &'static str)>,
}

impl DailyBudget {
    fn new(cap: u32) -> Self {
        Self {
            cap,
            state: Mutex::new((0, 0)),
            refused_day: AtomicI64::new(0),
            announced: Mutex::new((0, "")),
        }
    }

    /// Take one push from today's budget; `false` once the cap is spent or
    /// ServerChan has refused the rest of the day.
    fn try_take(&self, now_ms: i64) -> bool {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let day = serverchan_day(now_ms);
        if guard.0 != day {
            *guard = (day, 0);
        }
        if self.cap != 0 && guard.1 >= self.cap {
            return false;
        }
        if self.refused_day.load(Ordering::Acquire) == day {
            return false;
        }
        guard.1 = guard.1.saturating_add(1);
        true
    }

    /// Hand back a push ServerChan did not accept, so a refused request does
    /// not spend the day's budget.
    fn give_back(&self, now_ms: i64) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.0 == serverchan_day(now_ms) && guard.1 > 0 {
            guard.1 -= 1;
        }
    }

    /// How many pushes were taken today.
    fn taken(&self, now_ms: i64) -> u32 {
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.0 == serverchan_day(now_ms) {
            guard.1
        } else {
            0
        }
    }

    /// ServerChan refused a push because the day's quota is spent.
    fn refuse_rest_of_day(&self, now_ms: i64) {
        self.refused_day
            .store(serverchan_day(now_ms), Ordering::Release);
    }

    /// Why no push can be taken — `"cap"` or `"quota"` — when one cannot.
    fn blocked_by(&self, now_ms: i64) -> Option<&'static str> {
        let day = serverchan_day(now_ms);
        if self.refused_day.load(Ordering::Acquire) == day {
            return Some("quota");
        }
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (self.cap != 0 && guard.0 == day && guard.1 >= self.cap).then_some("cap")
    }

    /// Whether the standstill `cause` was not said today yet (and notes that
    /// it is being said now).
    fn first_time_saying(&self, now_ms: i64, cause: &'static str) -> bool {
        let mut guard = self
            .announced
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let day = serverchan_day(now_ms);
        if *guard == (day, cause) {
            return false;
        }
        *guard = (day, cause);
        true
    }

    /// Today's count as it is written down for the next hub process.
    fn state_at(&self, now_ms: i64) -> BudgetState {
        let day = serverchan_day(now_ms);
        let guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        BudgetState {
            day,
            taken: if guard.0 == day { guard.1 } else { 0 },
            refused: self.refused_day.load(Ordering::Acquire) == day,
        }
    }

    /// Take back what the last hub process wrote down — only when it is
    /// about today; `false` when it is not. Without this every restart handed
    /// the hub its cap a second time, and on a development day the hub is
    /// swapped many times.
    fn restore(&self, now_ms: i64, saved: BudgetState) -> bool {
        if saved.day != serverchan_day(now_ms) {
            return false;
        }
        *self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = (saved.day, saved.taken);
        if saved.refused {
            self.refused_day.store(saved.day, Ordering::Release);
        }
        true
    }
}

fn serverchan_day(now_ms: i64) -> i64 {
    (now_ms + SERVERCHAN_DAY_OFFSET_MS).div_euclid(DAY_MS)
}

/// Send one rendered notification to every sink in `sinks` that is configured,
/// concurrently, and tally what each did. `hub` is the hub for the calls a
/// machine makes for it.
#[allow(clippy::too_many_arguments)]
async fn send_notification_message(
    client: &reqwest::Client,
    config: &NotifyConfig,
    serverchan_budget: &DailyBudget,
    tallies: &Mutex<[SinkTally; 3]>,
    hub: Option<&AppState>,
    message: &NotificationMessage,
    sinks: Sinks,
) {
    let serverchan = sinks == Sinks::All;
    let (webhook, telegram, serverchan) = tokio::join!(
        send_webhook(client, config, message),
        send_telegram(client, config, hub, message),
        async {
            if serverchan {
                let outcome = send_serverchan(client, config, serverchan_budget, message).await;
                // The day's count changed (or a refusal ended the day): write
                // it down, so that the next hub process starts from it.
                if let Some(hub) = hub {
                    persist_serverchan_budget(hub, serverchan_budget).await;
                }
                outcome
            } else {
                None
            }
        },
    );
    let now = crate::state::now_ms();
    let mut tallies = tallies
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    for (index, outcome) in [
        (WEBHOOK, webhook),
        (TELEGRAM, telegram),
        (SERVERCHAN, serverchan),
    ] {
        if let Some(outcome) = outcome {
            tallies[index].note(outcome, now);
        }
    }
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
        let (queue_tx, queue_rx) = mpsc::channel::<(NotificationMessage, Sinks)>(capacity.max(1));
        let serverchan_budget = Arc::new(DailyBudget::new(config.serverchan_daily_cap));
        let notifier = Self {
            client,
            config,
            seen: Mutex::new(BoundedSeen::new(SEEN_CAPACITY)),
            queue_tx,
            queue_rx: Mutex::new(Some(queue_rx)),
            workers_started: AtomicBool::new(false),
            dropped: AtomicU64::new(0),
            serverchan_budget,
            hub: Arc::new(Mutex::new(None)),
            tallies: Arc::new(Mutex::new(Default::default())),
        };
        notifier.ensure_workers_started();
        notifier
    }

    /// Say which hub this notifier belongs to, for the calls a machine makes
    /// for the hub (Telegram). Called once the hub state exists.
    pub fn attach_hub(&self, hub: AppState) {
        *self
            .hub
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(hub);
    }

    /// Take back the day's ServerChan count the last hub process wrote down
    /// (the hub's start reads it, [`restore_serverchan_budget`]). `false` when
    /// what was written down is not about today.
    pub fn restore_serverchan_budget(&self, saved: BudgetState) -> bool {
        self.serverchan_budget
            .restore(crate::state::now_ms(), saved)
    }

    fn hub(&self) -> Option<AppState> {
        self.hub
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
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
            let serverchan_budget = Arc::clone(&self.serverchan_budget);
            let hub = Arc::clone(&self.hub);
            let tallies = Arc::clone(&self.tallies);
            handle.spawn(async move {
                loop {
                    let incoming = {
                        let mut guard = rx.lock().await;
                        guard.recv().await
                    };
                    let Some((message, sinks)) = incoming else {
                        break;
                    };
                    let hub = hub
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone();
                    send_notification_message(
                        &client,
                        &config,
                        &serverchan_budget,
                        &tallies,
                        hub.as_ref(),
                        &message,
                        sinks,
                    )
                    .await;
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

    /// The three sinks as `GET /api/v1/notify/status` shows them.
    pub fn status(&self) -> SinkStatuses {
        let tallies = self
            .tallies
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let now = crate::state::now_ms();
        let budget = &self.serverchan_budget;
        SinkStatuses {
            webhook: SinkStatus {
                configured: self.config.webhook_enabled(),
                tally: tallies[WEBHOOK],
            },
            telegram: SinkStatus {
                configured: self.config.telegram_enabled(),
                tally: tallies[TELEGRAM],
            },
            serverchan: ServerChanStatus {
                sink: SinkStatus {
                    configured: self.config.serverchan_enabled(),
                    tally: tallies[SERVERCHAN],
                },
                daily_cap: self.config.serverchan_daily_cap,
                taken_today: budget.taken(now),
                stopped_by: budget.blocked_by(now),
            },
        }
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
        let hub = self.hub();
        for message in &messages {
            send_notification_message(
                &self.client,
                &self.config,
                &self.serverchan_budget,
                &self.tallies,
                hub.as_ref(),
                message,
                Sinks::All,
            )
            .await;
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
            self.enqueue(message, Sinks::All);
        }
    }

    /// A message of the hub's own — an alert it raised about itself — to the
    /// sinks in `sinks`, queued like an event's notification. With
    /// [`Sinks::NoServerChan`] it never spends a push the outage alert may need.
    pub fn notify_text_detached(&self, sinks: Sinks, kind: &str, title: &str, text: &str) {
        let now = crate::state::now_ms();
        let message = NotificationMessage {
            kind: kind.to_string(),
            event_id: format!(
                "hub:{kind}:{now}:{}",
                TEXT_SEQ.fetch_add(1, Ordering::Relaxed)
            ),
            session_id: "-".to_string(),
            title: truncate_chars(title, MAX_TEXT_CHARS),
            text: truncate_chars(text, MAX_TEXT_CHARS),
            timestamp: now,
        };
        self.send_detached(message, sinks);
    }

    /// A derived `NoticeRecord` (W5-6) to the sinks in `sinks`, carrying
    /// the session identity. Queued like an event's notification; the
    /// outbox worker owns retry/dedupe state.
    pub fn notify_notice_detached(
        &self,
        sinks: Sinks,
        session_id: &str,
        kind: &str,
        title: &str,
        text: &str,
    ) {
        let now = crate::state::now_ms();
        let message = NotificationMessage {
            kind: kind.to_string(),
            event_id: format!(
                "notice:{session_id}:{kind}:{now}:{}",
                TEXT_SEQ.fetch_add(1, Ordering::Relaxed)
            ),
            session_id: session_id.to_string(),
            title: truncate_chars(title, MAX_TEXT_CHARS),
            text: truncate_chars(text, MAX_TEXT_CHARS),
            timestamp: now,
        };
        self.send_detached(message, sinks);
    }

    fn send_detached(&self, message: NotificationMessage, sinks: Sinks) {
        if !self.config.has_sink(sinks) {
            return;
        }
        {
            let mut seen = self
                .seen
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            seen.insert(message.event_id.clone());
        }
        self.enqueue(&message, sinks);
    }

    fn enqueue(&self, message: &NotificationMessage, sinks: Sinks) {
        // P0 S-02 (A-02): redact credentials/tokens across EVERY outbound
        // notification sink (Telegram, Webhook, ServerChan) before delivery.
        let mut sanitized = message.clone();
        sanitized.title = berry_protocol::bots::redact_secrets(&sanitized.title);
        sanitized.text = berry_protocol::bots::redact_secrets(&sanitized.text);
        {
            match self.queue_tx.try_send((sanitized, sinks)) {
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

/// What the hub would tell a person through, and what became of each channel's
/// attempts since it started (`GET /api/v1/notify/status`, an administrator's
/// request). It answers "does the channel work" from what already happened —
/// no test push, no log search — and names no key: whether a sink is
/// configured, counts, and times.
pub async fn notify_status(state: &AppState) -> NotifyStatus {
    let config = &state.config.notify;
    let plain = |configured: bool| SinkStatus {
        configured,
        tally: SinkTally::default(),
    };
    let statuses = state.notifier.as_ref().map_or(
        SinkStatuses {
            webhook: plain(config.webhook_enabled()),
            telegram: plain(config.telegram_enabled()),
            serverchan: ServerChanStatus {
                sink: plain(config.serverchan_enabled()),
                daily_cap: config.serverchan_daily_cap,
                taken_today: 0,
                stopped_by: None,
            },
        },
        |notifier| notifier.status(),
    );
    NotifyStatus {
        turn_end: config.turn_end.as_str(),
        webhook: statuses.webhook,
        telegram: statuses.telegram,
        server_chan: statuses.serverchan,
        web_push: crate::push::status(state).await,
    }
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/notify/status", get(status))
}

async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<NotifyStatus>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    require_admin(&caller)?;
    Ok(Json(notify_status(&state).await))
}

/// Numbers the hub's own messages, so that two in one millisecond are two.
static TEXT_SEQ: AtomicU64 = AtomicU64::new(1);

async fn send_webhook(
    client: &reqwest::Client,
    config: &NotifyConfig,
    message: &NotificationMessage,
) -> Option<SinkOutcome> {
    let url = config.webhook_url.as_deref()?;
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
        Ok(resp) if resp.status().is_success() => {
            tracing::info!(
                sink = "webhook",
                event_id = %message.event_id,
                "webhook took the message"
            );
            Some(SinkOutcome::Taken)
        }
        Ok(resp) => {
            tracing::warn!(
                sink = "webhook",
                event_id = %message.event_id,
                status = resp.status().as_u16(),
                "notification sink returned non-2xx"
            );
            Some(SinkOutcome::Refused)
        }
        Err(err) => {
            tracing::warn!(
                sink = "webhook",
                event_id = %message.event_id,
                error = %err.without_url(),
                "notification request failed"
            );
            Some(SinkOutcome::Failed)
        }
    }
}

async fn send_telegram(
    client: &reqwest::Client,
    config: &NotifyConfig,
    hub: Option<&AppState>,
    message: &NotificationMessage,
) -> Option<SinkOutcome> {
    let (Some(token), Some(chat_id)) = (
        config.telegram_bot_token.as_deref(),
        config.telegram_chat_id.as_deref(),
    ) else {
        return None;
    };
    // The URL carries the bot token: it never reaches a log line.
    let url = format!(
        "{}/bot{}/sendMessage",
        config.telegram_api_base.trim_end_matches('/'),
        token
    );
    let body = serde_json::to_vec(&json!({
        "chat_id": telegram_chat_id_value(chat_id),
        "text": format!("[{}] {}\n{}", message.kind, message.title, message.text),
    }))
    .unwrap_or_default();
    let direct = client
        .post(&url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body.clone())
        .send()
        .await;
    let (outcome, how) = match direct {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let bytes = resp.bytes().await.unwrap_or_default();
            (telegram_outcome(status, &bytes), "direct")
        }
        Err(err) => {
            // No answer at all. The hub's host has no way to the Bot API; a
            // machine that does makes the same call through the relay's
            // machine-call path (as a push to FCM goes), the hub's answer being
            // what the Bot API answered there.
            let Some(hub) = hub else {
                tracing::warn!(
                    sink = "telegram",
                    event_id = %message.event_id,
                    error = %err.without_url(),
                    "notification request failed"
                );
                return Some(SinkOutcome::Failed);
            };
            let mut headers = BTreeMap::new();
            headers.insert(
                reqwest::header::CONTENT_TYPE.as_str().to_string(),
                "application/json".to_string(),
            );
            match crate::relay::http_via_machine(hub, "POST", &url, headers, &body, "default").await
            {
                Ok((status, bytes)) => (telegram_outcome(status, &bytes), "machine"),
                Err(_) => {
                    // A machine's reason may name the URL it was asked to call,
                    // and the URL carries the token: the reason is not logged.
                    tracing::warn!(
                        sink = "telegram",
                        event_id = %message.event_id,
                        "the hub cannot reach the Bot API, and no online machine could make the call for it"
                    );
                    return Some(SinkOutcome::Failed);
                }
            }
        }
    };
    match outcome {
        Ok(()) => {
            tracing::info!(
                sink = "telegram",
                event_id = %message.event_id,
                via = how,
                "telegram took the message"
            );
            Some(SinkOutcome::Taken)
        }
        Err(reason) => {
            tracing::warn!(
                sink = "telegram",
                event_id = %message.event_id,
                status = %reason,
                "telegram refused the message"
            );
            Some(SinkOutcome::Refused)
        }
    }
}

/// What the Bot API answered: it took the message, or it refused it — the
/// status is not 2xx and `ok` is false, with a `description`.
fn telegram_outcome(status: u16, body: &[u8]) -> Result<(), String> {
    let reply = serde_json::from_slice::<Value>(body).ok();
    if let Some(reply) = reply.as_ref() {
        if reply.get("ok").and_then(Value::as_bool) == Some(true) && (200..300).contains(&status) {
            return Ok(());
        }
        let description = reply
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("");
        return Err(if description.is_empty() {
            format!("status {status}")
        } else {
            format!("status {status}: {description}")
        });
    }
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("status {status}"))
    }
}

/// Why ServerChan did not take a push.
#[derive(Debug, PartialEq, Eq)]
enum ServerChanRefusal {
    /// The day's quota is spent: nothing more is tried today.
    Quota(String),
    Other(String),
}

/// ServerChan answers HTTP 200 with a non-zero `code` when it refuses a push
/// (unknown key, over quota), so the status line alone cannot tell whether the
/// message left: the body's `code` can. The spent quota is `code 40001` saying
/// so ("超过当天的发送次数限制"); the same code with other words is another fault.
async fn serverchan_outcome(resp: reqwest::Response) -> Result<(), ServerChanRefusal> {
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let body = serde_json::from_str::<Value>(&text).ok();
    let code = body
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(Value::as_i64);
    match code {
        Some(0) => Ok(()),
        Some(code) => {
            let detail = body
                .as_ref()
                .and_then(|v| v.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let reason = if detail.is_empty() {
                format!("code {code}")
            } else {
                format!("code {code}: {detail}")
            };
            let spent_quota = code == 40001 && detail.contains("发送次数");
            Err(if spent_quota {
                ServerChanRefusal::Quota(reason)
            } else {
                ServerChanRefusal::Other(reason)
            })
        }
        // Not the shape we know: go by the status line.
        None if status.is_success() => Ok(()),
        None => Err(ServerChanRefusal::Other(format!(
            "status {}",
            status.as_u16()
        ))),
    }
}

/// At the hub's start, before any push can be sent: read back the day's
/// ServerChan count the last hub process wrote down. The count is what keeps
/// the hub to its cap; a cap that a restart forgets is no cap — the hub is
/// swapped many times on a development day, and each swap would hand it the
/// day's pushes again, out of the share the outage alert relies on.
pub async fn restore_serverchan_budget(state: &AppState) {
    let Some(notifier) = state.notifier.as_ref() else {
        return;
    };
    let read = match state
        .store
        .get_hub_setting(SERVERCHAN_BUDGET_SETTING_KEY)
        .await
    {
        Ok(Some(row)) => serde_json::from_value::<BudgetState>(row.value).ok(),
        Ok(None) => None,
        Err(err) => {
            tracing::warn!(
                error = %err,
                "the day's ServerChan count could not be read back; the hub starts it at zero"
            );
            None
        }
    };
    if let Some(saved) = read
        && notifier.restore_serverchan_budget(saved)
    {
        tracing::info!(
            day = saved.day,
            taken = saved.taken,
            refused = saved.refused,
            "the day's ServerChan count was read back"
        );
    }
}

/// Write the day's ServerChan count down after it changed. Best-effort like
/// the rest of this module: a write that fails is said once in the log, and
/// the pushes go on — the worst case is the one before this existed.
async fn persist_serverchan_budget(hub: &AppState, budget: &DailyBudget) {
    let saved = budget.state_at(crate::state::now_ms());
    if let Err(err) = hub
        .store
        .put_internal_setting(SERVERCHAN_BUDGET_SETTING_KEY, &json!(saved))
        .await
    {
        tracing::warn!(
            error = %err,
            "the day's ServerChan count could not be written down; a restart would start it again"
        );
    }
}

async fn send_serverchan(
    client: &reqwest::Client,
    config: &NotifyConfig,
    budget: &DailyBudget,
    message: &NotificationMessage,
) -> Option<SinkOutcome> {
    let sendkey = config.serverchan_sendkey.as_deref()?;
    let now = crate::state::now_ms();
    if !budget.try_take(now) {
        let cause = budget.blocked_by(now).unwrap_or("cap");
        if budget.first_time_saying(now, cause) {
            tracing::warn!(
                sink = "serverchan",
                cap = budget.cap,
                cause,
                "serverchan gets nothing more today; the rest of the day's pushes are left to the outage alert (the count resets at Beijing midnight)"
            );
        }
        return Some(SinkOutcome::Held);
    }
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
    let mut outcome = SinkOutcome::Failed;
    match client.post(&url).json(&body).send().await {
        Ok(resp) => {
            outcome = SinkOutcome::Refused;
            match serverchan_outcome(resp).await {
                Ok(()) => outcome = SinkOutcome::Taken,
                Err(ServerChanRefusal::Quota(reason)) => {
                    budget.refuse_rest_of_day(now);
                    tracing::warn!(
                        sink = "serverchan",
                        event_id = %message.event_id,
                        reason = %reason,
                        "serverchan refused the push: the day's quota is spent, nothing more is tried before Beijing midnight"
                    );
                }
                Err(ServerChanRefusal::Other(reason)) => {
                    tracing::warn!(
                        sink = "serverchan",
                        event_id = %message.event_id,
                        reason = %reason,
                        "serverchan refused the push"
                    );
                }
            }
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
    if outcome == SinkOutcome::Taken {
        tracing::info!(
            sink = "serverchan",
            event_id = %message.event_id,
            taken = budget.taken(now),
            cap = budget.cap,
            "serverchan took the push"
        );
    } else {
        // Nothing reached the user, so the push does not spend the day's budget.
        budget.give_back(now);
    }
    Some(outcome)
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
        /// Response body; `None` answers "ok".
        reply: Option<String>,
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
        let reply = state.reply.clone().unwrap_or_else(|| "ok".to_string());
        (status, reply).into_response()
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

        /// A sink that answers every request with `status` and `reply`.
        async fn start_replying(status: u16, reply: &str) -> Self {
            Self::start_full(status, 0, Some(reply.to_string())).await
        }

        async fn start_with(status: u16, delay_ms: u64) -> Self {
            Self::start_full(status, delay_ms, None).await
        }

        async fn start_full(status: u16, delay_ms: u64, reply: Option<String>) -> Self {
            let requests = Arc::new(Mutex::new(Vec::new()));
            let state = FakeState {
                requests: Arc::clone(&requests),
                status,
                delay_ms,
                reply,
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
                            description: None,
                        },
                        PermissionOption {
                            option_id: "reject_once".into(),
                            name: "Reject once".into(),
                            kind: "reject_once".into(),
                            description: None,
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

                error_id: None,
                error_kind: None,
                exit_code: None,
                signal: None,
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
            serverchan_daily_cap: 0,
            timeout_ms: 2000,
            turn_end: TurnEndMode::Failed,
        }
    }

    // ---- sinks -----------------------------------------------------------

    #[tokio::test]
    async fn the_tally_says_what_each_sink_did() {
        // Webhook and Telegram answer "taken"; ServerChan answers that the day's quota is spent.
        let taking = FakeServer::start_replying(200, r#"{"ok":true}"#).await;
        let spent =
            FakeServer::start_replying(200, r#"{"code":40001,"message":"超过当天的发送次数限制"}"#)
                .await;
        let notifier = Notifier::new(NotifyConfig {
            webhook_url: Some(format!("{}/hook", taking.base)),
            telegram_bot_token: Some("TG_TOKEN".into()),
            telegram_chat_id: Some("42".into()),
            telegram_api_base: taking.base.clone(),
            serverchan_sendkey: Some("SCKEY".into()),
            serverchan_api_base: spent.base.clone(),
            serverchan_daily_cap: 2,
            ..NotifyConfig::default()
        });
        let fresh = notifier.status();
        assert_eq!(
            fresh.serverchan,
            ServerChanStatus {
                sink: SinkStatus {
                    configured: true,
                    tally: SinkTally::default(),
                },
                daily_cap: 2,
                taken_today: 0,
                stopped_by: None,
            }
        );
        assert_eq!(
            fresh.webhook,
            SinkStatus {
                configured: true,
                tally: SinkTally::default()
            }
        );

        notifier
            .notify_event(&turn_ended_event("evt-tally-1", "failed"))
            .await;
        let status = notifier.status();
        assert_eq!(status.webhook.tally.taken, 1);
        assert_eq!(status.webhook.tally.last, Some("taken"));
        assert_eq!(status.telegram.tally.taken, 1);
        assert_eq!(status.serverchan.sink.tally.refused, 1);
        assert_eq!(status.serverchan.sink.tally.last, Some("refused"));
        assert_eq!(status.serverchan.taken_today, 0);
        assert_eq!(status.serverchan.stopped_by, Some("quota"));

        // The next message: the two that take it take it again; ServerChan is
        // held without a request being made.
        notifier
            .notify_event(&turn_ended_event("evt-tally-2", "failed"))
            .await;
        let status = notifier.status();
        assert_eq!(status.webhook.tally.taken, 2);
        assert_eq!(status.telegram.tally.taken, 2);
        assert_eq!(status.serverchan.sink.tally.held, 1);
        assert_eq!(status.serverchan.sink.tally.last, Some("held"));
        assert_eq!(status.serverchan.sink.tally.refused, 1);
        assert!(status.serverchan.sink.tally.last_at.is_some());
        assert_eq!(spent.requests().len(), 1);
    }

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

    fn serverchan_reply(status: u16, body: &str) -> reqwest::Response {
        reqwest::Response::from(
            axum::http::Response::builder()
                .status(status)
                .body(reqwest::Body::from(body.to_string()))
                .expect("build response"),
        )
    }

    #[test]
    fn daily_budget_stops_at_cap_gives_back_and_rolls_over() {
        let budget = DailyBudget::new(2);
        let day = 1_700_000_000_000_i64;
        assert!(budget.try_take(day));
        assert!(budget.try_take(day + 1));
        assert!(!budget.try_take(day + 2), "the cap is spent for the day");
        budget.give_back(day + 3);
        assert!(budget.try_take(day + 4), "a refused push frees its place");
        assert!(!budget.try_take(day + 5));
        assert!(
            budget.try_take(day + DAY_MS),
            "the budget returns with the day"
        );
        // Beijing midnight: 16:00 UTC.
        let utc_noon = day / DAY_MS * DAY_MS + 12 * 60 * 60 * 1000;
        let fresh = DailyBudget::new(1);
        assert!(fresh.try_take(utc_noon));
        assert!(!fresh.try_take(utc_noon + 3 * 60 * 60 * 1000));
        assert!(fresh.try_take(utc_noon + 4 * 60 * 60 * 1000 + 1));
        assert!(DailyBudget::new(0).try_take(day), "a cap of 0 is no cap");
    }

    #[test]
    fn a_days_count_is_written_down_and_taken_back_by_the_next_process() {
        let day = 1_700_000_000_000_i64;
        let first = DailyBudget::new(2);
        assert!(first.try_take(day));
        assert!(first.try_take(day + 1));
        let written = first.state_at(day + 2);
        assert_eq!(
            written,
            BudgetState {
                day: serverchan_day(day),
                taken: 2,
                refused: false,
            }
        );

        // The next hub process starts where the last one stopped.
        let next = DailyBudget::new(2);
        assert!(next.try_take(day + 3), "a fresh budget knows nothing yet");
        assert!(next.restore(day + 4, written));
        assert!(
            !next.try_take(day + 5),
            "the cap stays spent across the restart"
        );
        assert_eq!(next.blocked_by(day + 5), Some("cap"));
        assert_eq!(next.taken(day + 5), 2);
        next.give_back(day + 6);
        assert_eq!(next.taken(day + 6), 1);

        // A refusal ServerChan made is the last process's to remember too.
        let first = DailyBudget::new(2);
        first.refuse_rest_of_day(day + 10);
        let written = first.state_at(day + 11);
        assert!(written.refused);
        let next = DailyBudget::new(2);
        assert!(next.restore(day + 12, written));
        assert!(!next.try_take(day + 13));
        assert_eq!(next.blocked_by(day + 13), Some("quota"));

        // Yesterday's count is not today's.
        let next = DailyBudget::new(1);
        assert!(!next.restore(day + DAY_MS, written));
        assert!(next.try_take(day + DAY_MS));
    }

    #[tokio::test]
    async fn serverchan_judges_by_the_bodys_code_not_the_status_line() {
        let accepted = r#"{"code":0,"message":"","data":{"pushid":"1"}}"#;
        assert!(
            serverchan_outcome(serverchan_reply(200, accepted))
                .await
                .is_ok()
        );
        let refused = r#"{"code":40001,"message":"[AUTH]no such user","data":{}}"#;
        assert_eq!(
            serverchan_outcome(serverchan_reply(200, refused)).await,
            Err(ServerChanRefusal::Other(
                "code 40001: [AUTH]no such user".to_string()
            ))
        );
        // What the live account answered on 2026-12-28 once its five pushes were used.
        let spent =
            r#"{"code":40001,"message":"[AUTH]超过当天的发送次数限制[5]，请稍后再试","data":{}}"#;
        assert_eq!(
            serverchan_outcome(serverchan_reply(200, spent)).await,
            Err(ServerChanRefusal::Quota(
                "code 40001: [AUTH]超过当天的发送次数限制[5]，请稍后再试".to_string()
            ))
        );
        assert_eq!(
            serverchan_outcome(serverchan_reply(502, "bad gateway")).await,
            Err(ServerChanRefusal::Other("status 502".to_string()))
        );
        assert!(serverchan_outcome(serverchan_reply(204, "")).await.is_ok());
    }

    #[test]
    fn telegram_is_judged_by_ok_not_the_status_line() {
        assert_eq!(telegram_outcome(200, br#"{"ok":true,"result":{}}"#), Ok(()));
        assert_eq!(
            telegram_outcome(401, br#"{"ok":false,"description":"Unauthorized"}"#),
            Err("status 401: Unauthorized".to_string())
        );
        assert_eq!(
            telegram_outcome(200, br#"{"ok":false,"description":"chat not found"}"#),
            Err("status 200: chat not found".to_string())
        );
        assert_eq!(
            telegram_outcome(502, b"<html>bad gateway</html>"),
            Err("status 502".to_string())
        );
    }

    #[test]
    fn a_refused_quota_stops_the_day_and_is_said_once() {
        let budget = DailyBudget::new(0);
        let day = 1_700_000_000_000_i64;
        assert!(budget.try_take(day), "no cap: the first push goes");
        assert_eq!(budget.blocked_by(day), None);
        budget.refuse_rest_of_day(day);
        assert!(
            !budget.try_take(day + 1),
            "ServerChan refused the rest of the day"
        );
        assert_eq!(budget.blocked_by(day + 1), Some("quota"));
        assert!(
            budget.first_time_saying(day + 1, "quota"),
            "said the first time"
        );
        assert!(!budget.first_time_saying(day + 2, "quota"), "not again");
        assert!(budget.try_take(day + DAY_MS), "and again with the next day");

        let capped = DailyBudget::new(1);
        assert!(capped.try_take(day));
        assert!(!capped.try_take(day));
        assert_eq!(capped.blocked_by(day), Some("cap"));
        assert_eq!(capped.taken(day), 1);
        assert!(capped.first_time_saying(day, "cap"));
        assert!(!capped.first_time_saying(day, "cap"));
    }

    #[tokio::test]
    async fn serverchan_stops_at_its_daily_cap() {
        let fake = FakeServer::start().await;
        let config = NotifyConfig {
            serverchan_sendkey: Some("SCKEY".into()),
            serverchan_api_base: fake.base.clone(),
            serverchan_daily_cap: 1,
            ..NotifyConfig::default()
        };
        let notifier = Notifier::new(config);

        notifier
            .notify_event(&turn_ended_event("evt-cap-1", "failed"))
            .await;
        notifier
            .notify_event(&turn_ended_event("evt-cap-2", "failed"))
            .await;

        assert_eq!(
            fake.requests().len(),
            1,
            "the second push of the day is not sent"
        );
    }

    #[tokio::test]
    async fn serverchan_push_refused_with_http_200_frees_its_place() {
        let refusing = FakeServer::start_replying(
            200,
            r#"{"code":40001,"message":"[AUTH]no such user","data":{}}"#,
        )
        .await;
        let config = NotifyConfig {
            serverchan_sendkey: Some("SCKEY".into()),
            serverchan_api_base: refusing.base.clone(),
            serverchan_daily_cap: 1,
            ..NotifyConfig::default()
        };
        let notifier = Notifier::new(config);
        notifier
            .notify_event(&turn_ended_event("evt-refused-1", "failed"))
            .await;
        notifier
            .notify_event(&turn_ended_event("evt-refused-2", "failed"))
            .await;
        assert_eq!(
            refusing.requests().len(),
            2,
            "a push ServerChan refused does not spend the day's budget"
        );
    }

    #[tokio::test]
    async fn serverchan_spent_quota_stops_the_days_pushes() {
        let refusing = FakeServer::start_replying(
            200,
            r#"{"code":40001,"message":"[AUTH]超过当天的发送次数限制[5]，请稍后再试","data":{}}"#,
        )
        .await;
        let config = NotifyConfig {
            serverchan_sendkey: Some("SCKEY".into()),
            serverchan_api_base: refusing.base.clone(),
            ..NotifyConfig::default()
        };
        let notifier = Notifier::new(config);
        for id in ["evt-quota-1", "evt-quota-2", "evt-quota-3"] {
            notifier.notify_event(&turn_ended_event(id, "failed")).await;
        }
        assert_eq!(
            refusing.requests().len(),
            1,
            "once ServerChan says the day's quota is spent, nothing more is tried that day"
        );
    }

    #[tokio::test]
    async fn a_hub_alert_never_reaches_serverchan() {
        let fake = FakeServer::start().await;
        let config = NotifyConfig {
            webhook_url: Some(format!("{}/hook", fake.base)),
            serverchan_sendkey: Some("SCKEY".into()),
            serverchan_api_base: fake.base.clone(),
            ..NotifyConfig::default()
        };
        let notifier = Notifier::new(config);
        notifier.notify_text_detached(
            Sinks::NoServerChan,
            "alert",
            "Berry 中枢：runner 离线",
            "机器「公司」已离线 2 分钟。",
        );
        tokio::time::sleep(Duration::from_millis(300)).await;
        let requests = fake.requests();
        assert_eq!(requests.len(), 1, "the webhook alone");
        assert_eq!(requests[0].path, "/hook");
        assert_eq!(requests[0].json()["kind"], "alert");
        assert!(
            !requests
                .iter()
                .any(|request| request.path.contains("SCKEY")),
            "an alert of the hub's own leaves the day's pushes to the outage alert"
        );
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
