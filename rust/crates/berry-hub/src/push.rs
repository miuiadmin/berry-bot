//! Web Push: waking a browser whose page is not on screen.
//!
//! A page that is on screen gets its sessions' events itself, so the hub
//! sends no push for what it is told (`client.visibility`). A hidden page —
//! another tab, a minimized window, a closed browser whose service worker
//! lives on — is woken by a push to every subscription of the session's
//! namespace. An error is pushed whatever is on screen: it is what a person
//! wants to hear of even while looking elsewhere.
//!
//! The subscriptions are rows of `push_subscriptions`; each message is
//! encrypted to the browser's key and signed with the hub's VAPID key
//! (RFC 8030, RFC 8292), and sent to the push service's endpoint.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use axum::Router;
use axum::extract::State;
use axum::http::{HeaderMap, Request, Uri, header};
use axum::response::Json;
use axum::routing::{get, post, put};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use berry_protocol::event::{BerryEvent, BerryEventPayload};
use berry_protocol::{
    DeletePushSubscriptionRequest, PushKeyResponse, PushSendResult, PutPushSubscriptionRequest,
};
use berry_store::{PushSubscriptionRow, SessionRow};
use serde::Serialize;
use serde_json::json;
use web_push_native::jwt_simple::algorithms::{ECDSAP256PublicKeyLike, ES256KeyPair};
use web_push_native::p256::PublicKey;
use web_push_native::{Auth, WebPushBuilder};

use crate::auth::Caller;
use crate::config::PushConfig;
use crate::error::ApiError;
use crate::http::{effective_namespace, parse_json, require_client};
use crate::state::AppState;

/// How long the hub waits on a push service, and on reaching one.
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// The least time between two error pushes of one session: an agent that
/// retries can report an error a minute, and one notification a minute is
/// what a person wants of it.
const ERROR_PUSH_INTERVAL_MS: i64 = 60_000;
const ERROR_PUSHED_MAX: usize = 1024;
/// How long a push service keeps a message for a browser that is offline.
const MESSAGE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
/// Longest endpoint the hub stores, in characters.
const ENDPOINT_MAX_CHARS: usize = 4096;
/// Longest line of a notification's body, in characters.
const BODY_MAX_CHARS: usize = 280;
/// Longest session name in a notification, in characters.
const NAME_MAX_CHARS: usize = 80;
/// An administrator's subscriptions are kept under this namespace, as an
/// administrator's sessions are.
const DEFAULT_NAMESPACE: &str = "default";

// ---------------------------------------------------------------------------
// Which pages are on screen
// ---------------------------------------------------------------------------

/// By connection: the namespace a client connection follows (empty for an
/// administrator's, which follows every one) and whether its page is on
/// screen.
type Pages = HashMap<u64, (String, bool)>;

static PAGES: OnceLock<Mutex<Pages>> = OnceLock::new();
static NEXT_CONNECTION_ID: AtomicU64 = AtomicU64::new(1);

fn pages() -> &'static Mutex<Pages> {
    PAGES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_pages() -> std::sync::MutexGuard<'static, Pages> {
    pages()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A client connection's id, for what its page says about itself
/// ([`note_visibility`]); [`connection_closed`] forgets it.
pub fn new_connection() -> u64 {
    NEXT_CONNECTION_ID.fetch_add(1, Ordering::Relaxed)
}

/// A connection's page is on screen or hidden. An administrator's connection
/// (`namespace` empty) counts for every namespace, as its page shows them all.
pub fn note_visibility(connection: u64, namespace: &str, visible: bool) {
    lock_pages().insert(connection, (namespace.to_string(), visible));
}

/// The connection is gone: its page is told nothing more.
pub fn connection_closed(connection: u64) {
    lock_pages().remove(&connection);
}

/// Whether a page of `namespace` is on screen.
pub fn namespace_visible(namespace: &str) -> bool {
    lock_pages()
        .values()
        .any(|(followed, visible)| *visible && (followed.is_empty() || followed == namespace))
}

// ---------------------------------------------------------------------------
// What is pushed
// ---------------------------------------------------------------------------

/// What the service worker shows (`sw.ts` reads these names).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushPayload {
    pub title: String,
    pub body: String,
    /// Notifications of one tag replace each other on a device.
    pub tag: String,
    pub data: PushData,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushData {
    /// `permission-request` | `input-request` | `ready` | `turn-ended` |
    /// `model-error` | `test` | `alert`
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub session_id: Option<String>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

/// A push to make for an event, and whether it is made whatever is on screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Message {
    pub payload: PushPayload,
    pub always: bool,
}

/// `text` on one line, at most `max` characters, ending in `…` when cut.
fn brief(text: Option<&str>, max: usize) -> String {
    let line = text
        .unwrap_or_default()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = line.chars();
    let mut out: String = chars.by_ref().take(max.saturating_sub(1)).collect();
    if chars.next().is_some() {
        out.push('…');
    }
    out.trim().to_string()
}

/// The session as a person names it: its title, then the name, summary or
/// directory its metadata keeps, then the start of its id.
fn session_name(session: &SessionRow) -> String {
    // A metadata key's own text, or the text of what it holds (`summary.text`).
    let text = |key: &str| -> Option<String> {
        let value = session.metadata.as_ref()?.get(key)?;
        let text = value
            .as_str()
            .or_else(|| value.get("text").and_then(serde_json::Value::as_str))?;
        let text = text.trim();
        (!text.is_empty()).then(|| text.to_string())
    };
    if let Some(title) = session
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        return title.to_string();
    }
    if let Some(name) = text("name") {
        return name;
    }
    if let Some(summary) = text("summary") {
        return summary;
    }
    let directory = text("path").or_else(|| session.cwd.clone());
    if let Some(last) = directory.and_then(|path| {
        path.rsplit('/')
            .find(|part| !part.is_empty())
            .map(str::to_string)
    }) {
        return last;
    }
    session.id.chars().take(8).collect()
}

/// The session as a person names it (the same text Web Push titles use).
pub(crate) fn session_name_for_push(session: &SessionRow) -> String {
    session_name(session)
}

/// The agent as it is named in a sentence: `claude` → `Claude`, `dsh` → `DSH`.
fn agent_label(agent: Option<&str>) -> String {
    let Some(agent) = agent.map(str::trim).filter(|s| !s.is_empty()) else {
        return "Agent".to_string();
    };
    if agent.len() <= 3 {
        return agent.to_uppercase();
    }
    let mut chars = agent.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
        None => "Agent".to_string(),
    }
}

/// The title of an error push: the kind a person scans for, never the
/// provider's own text (which can carry a path or a credential).
pub fn error_title(kind: &str) -> &'static str {
    match kind {
        "usage_limit" => "Quota exhausted",
        "rate_limit" => "Rate limited",
        "transport_error" => "Agent transport closed",
        "timeout" => "Agent request timed out",
        "agent_unavailable" => "Agent unavailable",
        _ => "Model error",
    }
}

/// The title of a push for a turn that did not complete: `Turn failed`,
/// `Turn cancelled`, …
fn turn_ended_title(outcome: &str) -> String {
    let outcome = outcome.trim();
    if outcome.is_empty() {
        "Turn ended".to_string()
    } else {
        format!("Turn {outcome}")
    }
}

/// Whether a turn that did not complete is pushed under `turn_end` — the one
/// decision the notifier follows too (`BERRY_NOTIFY_TURN_END`), so that such
/// a turn is told of through every sink or through none.
pub fn turn_end_pushes(mode: crate::notify::TurnEndMode) -> bool {
    !matches!(mode, crate::notify::TurnEndMode::Off)
}

/// The push an event calls for, as the event alone tells it: a permission or
/// a question the agent waits for, a turn that ended (awaiting input, or not
/// having completed), or an error.
///
/// Whether an event has one is known from the event alone ([`PushForm::of`]),
/// and nearly every event has none — they are streaming deltas — so that is
/// asked before anything is started or read for a push (2026-12-29: a session
/// row was read for every event, a hundred and more a second whenever a few
/// sessions thought at once, for the few events a day that are pushed). What
/// a form then says of the session it is about — its name, its agent, where
/// it opens — is added when the session is read ([`PushForm::message`]).
#[derive(Debug, Clone, PartialEq, Eq)]
enum PushForm {
    /// The agent waits for a permission; `what` says for what, when that was said.
    Permission {
        request_id: String,
        what: Option<String>,
    },
    /// The agent waits for an answer; `prompt` is its question.
    Input { request_id: String, prompt: String },
    /// The turn completed; the agent waits for the next message.
    Ready,
    /// The turn ended another way. `title` says how; `error` is the agent's
    /// own account of it, when it gave one.
    Ended {
        title: String,
        error: Option<String>,
    },
    /// The model failed; `title` says of what kind.
    Error { title: String, event_id: String },
}

impl PushForm {
    /// The form an event calls for; `None` for every other kind of event.
    fn of(event: &BerryEvent) -> Option<Self> {
        match &event.payload {
            BerryEventPayload::PermissionRequested { request } => Some(Self::Permission {
                request_id: request.request_id.clone(),
                what: request
                    .title
                    .clone()
                    .or_else(|| request.description.clone())
                    .or_else(|| request.kind.clone()),
            }),
            BerryEventPayload::QuestionRequested { question } => Some(Self::Input {
                request_id: question.request_id.clone(),
                prompt: question
                    .prompt
                    .as_deref()
                    .filter(|prompt| !prompt.trim().is_empty())
                    .unwrap_or("Open the session to view and answer the question.")
                    .to_string(),
            }),
            BerryEventPayload::TurnEnded { outcome, .. } if outcome == "completed" => {
                Some(Self::Ready)
            }
            // A turn that did not complete. Whether it is told of is the
            // notifier's one decision (`turn_end_pushes`), and then it goes to
            // every sink, this one included: a push costs no quota, where
            // ServerChan has five a day and a phone saw nothing of a failed
            // turn.
            BerryEventPayload::TurnEnded { outcome, error, .. } => Some(Self::Ended {
                title: turn_ended_title(outcome),
                error: error
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string),
            }),
            BerryEventPayload::ErrorOccurred { error } => Some(Self::Error {
                title: error_title(&error.kind).to_string(),
                event_id: event.event_id.clone(),
            }),
            _ => None,
        }
    }

    /// The push itself, for the session the event belongs to.
    fn message(&self, session: &SessionRow) -> Message {
        let name = brief(Some(&session_name(session)), NAME_MAX_CHARS);
        let agent = agent_label(session.agent.as_deref());
        let (title, body, tag, kind, request_id, always) = match self {
            Self::Permission { request_id, what } => (
                "Permission requested".to_string(),
                format!("{name} · {}", brief(what.as_deref(), BODY_MAX_CHARS)),
                format!("permission-{}", session.id),
                "permission-request",
                Some(request_id.clone()),
                false,
            ),
            Self::Input { request_id, prompt } => (
                format!("{agent} needs your input"),
                format!("{}\n{name}", brief(Some(prompt), BODY_MAX_CHARS)),
                format!("input-request-{}", session.id),
                "input-request",
                Some(request_id.clone()),
                false,
            ),
            Self::Ready => (
                "Ready for input".to_string(),
                format!("{agent} is waiting in {name}"),
                format!("ready-{}", session.id),
                "ready",
                None,
                false,
            ),
            Self::Ended { title, error } => (
                title.clone(),
                match error {
                    Some(error) => {
                        format!("{agent} — {name}\n{}", brief(Some(error), BODY_MAX_CHARS))
                    }
                    None => format!("{agent} — {name}"),
                },
                format!("turn-ended-{}", session.id),
                "turn-ended",
                None,
                true,
            ),
            Self::Error { title, event_id } => (
                title.clone(),
                format!("{agent} — {name}"),
                // One per error: the errors of one session do not replace each other.
                format!("model-error-{}-{}", session.id, event_id),
                "model-error",
                None,
                true,
            ),
        };
        Message {
            payload: PushPayload {
                title,
                body,
                tag,
                data: PushData {
                    kind,
                    session_id: Some(session.id.clone()),
                    url: format!("/sessions/{}", session.id),
                    request_id,
                },
            },
            always,
        }
    }
}

/// The push an event calls for, if any: a permission or a question the agent
/// waits for, a turn that ended (awaiting input, or not having completed), or
/// an error.
pub fn message_for(event: &BerryEvent, session: &SessionRow) -> Option<Message> {
    PushForm::of(event).map(|form| form.message(session))
}

/// The push `POST /api/v1/push/test` makes.
fn test_message() -> PushPayload {
    PushPayload {
        title: "Berry Bot".to_string(),
        body: "Notifications from this hub work.".to_string(),
        tag: "berry-test".to_string(),
        data: PushData {
            kind: "test",
            session_id: None,
            url: "/".to_string(),
            request_id: None,
        },
    }
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/// What became of one message sent to one subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Sent,
    Failed,
    /// The push service no longer knows the subscription: the row is removed.
    Gone,
}

/// By session, when its last error was pushed (epoch ms; in memory).
static ERROR_PUSHED: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|passed| passed.as_millis() as i64)
        .unwrap_or(0)
}

/// Whether an error of the session is pushed at `now`: the first is, the
/// next only after [`ERROR_PUSH_INTERVAL_MS`].
fn error_is_due(session_id: &str, now: i64) -> bool {
    let mut last = ERROR_PUSHED
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(at) = last.get(session_id)
        && now - *at < ERROR_PUSH_INTERVAL_MS
    {
        return false;
    }
    if last.len() >= ERROR_PUSHED_MAX {
        last.retain(|_, at| now - *at < ERROR_PUSH_INTERVAL_MS);
    }
    last.insert(session_id.to_string(), now);
    true
}

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(SEND_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .unwrap_or_else(|err| {
                tracing::warn!(error = %err.without_url(), "push HTTP client; using the default");
                reqwest::Client::new()
            })
    })
}

fn decode_key(value: &str) -> Result<Vec<u8>, String> {
    URL_SAFE_NO_PAD
        .decode(value.trim())
        .map_err(|_| "key is not base64url".to_string())
}

/// The hub's VAPID key pair from its configured private key (32 bytes,
/// base64url). `None` when the hub has none, or one it cannot read.
pub fn vapid_key(config: &PushConfig) -> Option<ES256KeyPair> {
    let raw = decode_key(config.private_key.as_deref()?).ok()?;
    ES256KeyPair::from_bytes(&raw).ok()
}

/// The public key a browser subscribes with: 65 bytes, base64url.
pub fn public_key(key: &ES256KeyPair) -> String {
    URL_SAFE_NO_PAD.encode(key.public_key().public_key().to_bytes_uncompressed())
}

/// What a subscription needs for the hub to send to it: the push service's
/// address, the browser's public key and its auth secret — or why it cannot.
fn parts_of(subscription: &PushSubscriptionRow) -> Result<(Uri, PublicKey, Auth), String> {
    let endpoint = subscription
        .endpoint
        .parse::<Uri>()
        .map_err(|_| "endpoint is not a URL".to_string())?;
    let public = PublicKey::from_sec1_bytes(&decode_key(&subscription.p256dh)?)
        .map_err(|_| "p256dh is not a public key".to_string())?;
    let auth: Auth = decode_key(&subscription.auth)?
        .as_slice()
        .try_into()
        .map_err(|_| "auth is not 16 bytes".to_string())?;
    Ok((endpoint, public, auth))
}

fn build_request(
    config: &PushConfig,
    vapid: &ES256KeyPair,
    subscription: &PushSubscriptionRow,
    body: &str,
) -> Result<Request<Vec<u8>>, String> {
    let (endpoint, public, auth) = parts_of(subscription)?;
    WebPushBuilder::new(endpoint, public, auth)
        .with_valid_duration(MESSAGE_TTL)
        .with_vapid(vapid, config.subject())
        .build(body.as_bytes().to_vec())
        .map_err(|err| format!("push request could not be built: {err}"))
}

/// Where a subscription is named in a log: the start of its endpoint's hash,
/// never the endpoint (whoever knows it can push to that browser).
fn subscription_label(subscription: &PushSubscriptionRow) -> &str {
    &subscription.endpoint_hash[..12.min(subscription.endpoint_hash.len())]
}

/// Send one payload to one subscription, and keep the row straight.
async fn send_to(
    state: &AppState,
    vapid: &ES256KeyPair,
    subscription: &PushSubscriptionRow,
    payload: &PushPayload,
) -> Outcome {
    let payload_body = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    let request = match build_request(&state.config.push, vapid, subscription, &payload_body) {
        Ok(request) => request,
        Err(reason) => {
            // Keys the hub cannot use never become usable: the row goes.
            tracing::warn!(
                subscription = subscription_label(subscription),
                reason = %reason,
                "push subscription cannot be sent to; removed"
            );
            let _ = state
                .store
                .remove_push_subscription(&subscription.endpoint, None)
                .await;
            return Outcome::Failed;
        }
    };
    let (parts, body) = request.into_parts();
    let mut outgoing = http_client().post(parts.uri.to_string());
    for (name, value) in parts.headers.iter() {
        // reqwest states the length of the body it is given.
        if name == header::CONTENT_LENGTH {
            continue;
        }
        outgoing = outgoing.header(name.as_str(), value.as_bytes());
    }
    let status = match outgoing.body(body.clone()).send().await {
        Ok(response) => response.status().as_u16(),
        Err(err) => {
            // The hub's own network may not reach the push service (FCM is
            // unreachable from the hub host; the machines reach it). A
            // machine that can makes the same request through the relay's
            // machine-call path: the hub's status is what the push service
            // answered there.
            let mut headers = std::collections::BTreeMap::new();
            for (name, value) in parts.headers.iter() {
                if name == header::CONTENT_LENGTH {
                    continue;
                }
                if let Ok(text) = value.to_str() {
                    headers.insert(name.as_str().to_string(), text.to_string());
                }
            }
            // The body is the encrypted request (`body`), never the plaintext
            // payload: the machine forwards the request as the hub made it.
            match crate::relay::http_via_machine(
                state,
                "POST",
                &parts.uri.to_string(),
                headers,
                &body,
                &subscription.namespace,
            )
            .await
            {
                Ok((status, _)) => {
                    tracing::info!(
                        subscription = subscription_label(subscription),
                        status,
                        "push sent through a machine (the hub could not reach the push service)"
                    );
                    status
                }
                Err(reason) => {
                    let _ = state
                        .store
                        .push_subscription_failed(&subscription.endpoint_hash)
                        .await;
                    tracing::warn!(
                        subscription = subscription_label(subscription),
                        error = %err.without_url(),
                        via_machine = %reason,
                        "push service could not be reached"
                    );
                    return Outcome::Failed;
                }
            }
        }
    };
    match status {
        404 | 410 => {
            let _ = state
                .store
                .remove_push_subscription(&subscription.endpoint, None)
                .await;
            tracing::info!(
                subscription = subscription_label(subscription),
                status,
                "push subscription is gone; removed"
            );
            Outcome::Gone
        }
        200..=299 => {
            let _ = state
                .store
                .push_subscription_sent(&subscription.endpoint_hash)
                .await;
            Outcome::Sent
        }
        _ => {
            let _ = state
                .store
                .push_subscription_failed(&subscription.endpoint_hash)
                .await;
            tracing::warn!(
                subscription = subscription_label(subscription),
                status,
                "push service refused a message"
            );
            Outcome::Failed
        }
    }
}

/// Web Push since the hub started, as `GET /api/v1/notify/status` shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebPushStatus {
    pub enabled: bool,
    /// Subscriptions the hub holds, and how many of them took a push at least once.
    pub subscriptions: u32,
    pub subscriptions_delivered: u32,
    /// When a push last was taken (epoch ms).
    pub last_success_at: Option<i64>,
    pub sent: u64,
    pub failed: u64,
    pub last_at: Option<i64>,
    pub last_kind: Option<String>,
}

/// Web Push's tally, kept by the hub that made the pushes (not in a static:
/// one process may hold more than one hub).
#[derive(Clone, Default)]
pub struct PushTally(Arc<Mutex<PushTallyInner>>);

#[derive(Default)]
struct PushTallyInner {
    sent: u64,
    failed: u64,
    last_at: Option<i64>,
    last_kind: Option<&'static str>,
}

impl PushTally {
    fn note(&self, kind: &'static str, sent: u32, failed: u32) {
        if sent + failed == 0 {
            return;
        }
        let mut tally = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        tally.sent += u64::from(sent);
        tally.failed += u64::from(failed);
        tally.last_at = Some(now_ms());
        tally.last_kind = Some(kind);
    }
}

/// The Web Push half of `GET /api/v1/notify/status`.
pub async fn status(state: &AppState) -> WebPushStatus {
    let (subscriptions, delivered, last_success_at) =
        match state.store.list_push_subscriptions(None).await {
            Ok(rows) => (
                rows.len() as u32,
                rows.iter()
                    .filter(|row| row.last_success_at.is_some())
                    .count() as u32,
                rows.iter().filter_map(|row| row.last_success_at).max(),
            ),
            Err(err) => {
                tracing::warn!(error = %err, "push subscriptions could not be read");
                (0, 0, None)
            }
        };
    let tally = state
        .push_tally
        .0
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    WebPushStatus {
        enabled: state.config.push.enabled(),
        subscriptions,
        subscriptions_delivered: delivered,
        last_success_at,
        sent: tally.sent,
        failed: tally.failed,
        last_at: tally.last_at,
        last_kind: tally.last_kind.map(str::to_string),
    }
}

/// Push one payload to every subscription of `namespace` (of every namespace
/// for `None`), all at once.
pub async fn send_to_namespace(
    state: &AppState,
    namespace: Option<&str>,
    payload: &PushPayload,
) -> PushSendResult {
    match send_to_namespace_checked(state, namespace, payload).await {
        Ok(result) => result,
        Err(err) => {
            tracing::warn!(error = %err, "push subscriptions could not be read");
            PushSendResult::default()
        }
    }
}

/// Like [`send_to_namespace`] but surfaces a subscription-store read failure
/// instead of turning it into a silent zero-subscriber result (the durable
/// outbox must retry transient DB failures rather than mark the row sent).
pub(crate) async fn send_to_namespace_checked(
    state: &AppState,
    namespace: Option<&str>,
    payload: &PushPayload,
) -> Result<PushSendResult, String> {
    let Some(vapid) = vapid_key(&state.config.push) else {
        return Ok(PushSendResult::default());
    };
    let subscriptions = state
        .store
        .list_push_subscriptions(namespace)
        .await
        .map_err(|err| format!("push subscriptions could not be read: {err}"))?;
    let total = subscriptions.len() as u32;
    let sends = futures_util::future::join_all(
        subscriptions
            .iter()
            .map(|subscription| send_to(state, &vapid, subscription, payload)),
    )
    .await;
    let mut result = PushSendResult {
        subscriptions: total,
        ..PushSendResult::default()
    };
    for outcome in sends {
        match outcome {
            Outcome::Sent => result.sent += 1,
            Outcome::Failed => result.failed += 1,
            // A gone subscription is removed; it is not a failed delivery.
            Outcome::Gone => {}
        }
    }
    state
        .push_tally
        .note(payload.data.kind, result.sent, result.failed);
    Ok(result)
}

/// Push one derived `NoticeRecord` (W5-6) to the session's namespace. The
/// outbox worker owns retry/dedupe; this only makes the push and reports the
/// result. `always` records (terminal errors, fallbacks, agent crashes) are
/// not suppressed by a visible page; lower-priority records are.
pub async fn send_notice_push(
    state: &AppState,
    record: &berry_protocol::NoticeRecord,
    session: &SessionRow,
) -> Result<PushSendResult, String> {
    let name = brief(Some(&session_name(session)), NAME_MAX_CHARS);
    let agent = agent_label(session.agent.as_deref());
    let (kind, always) = match record.code.as_str() {
        "model.error" | "model.quota_exhausted" | "model.auth_failed" => ("model-error", true),
        "model.rate_limited" => ("model-error", true),
        "context.too_long" | "context.overflow" => ("model-error", true),
        "agent.exited" | "agent.abnormal" => ("model-error", true),
        _ => (
            "notice",
            matches!(
                record.severity,
                berry_protocol::notice_codes::Severity::Error
                    | berry_protocol::notice_codes::Severity::Critical
            ),
        ),
    };
    if !always && namespace_visible(&session.namespace) {
        return Ok(PushSendResult::default());
    }
    let title = record
        .title
        .clone()
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| notice_push_title(&record.code));
    let text = record
        .message
        .clone()
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| format!("{agent} — {name}"));
    let title = berry_protocol::bots::redact_secrets(&title);
    let text = berry_protocol::bots::redact_secrets(&text);
    let payload = PushPayload {
        title: brief(Some(&title), NAME_MAX_CHARS),
        body: brief(Some(&text), BODY_MAX_CHARS),
        tag: format!("notice-{}", record.notice_id),
        data: PushData {
            kind,
            session_id: Some(session.id.clone()),
            url: format!("/sessions/{}", session.id),
            request_id: None,
        },
    };
    send_to_namespace_checked(state, Some(&session.namespace), &payload).await
}

/// Push a session-less hub alert to the `default` namespace's subscriptions
/// (`W0-01` durable `alert.generic` outbox rows).
pub async fn send_global_alert_push(
    state: &AppState,
    title: &str,
    body: &str,
    tag: &str,
) -> Result<PushSendResult, String> {
    send_to_namespace_checked(
        state,
        Some("default"),
        &global_alert_payload(title, body, tag),
    )
    .await
}

fn global_alert_payload(title: &str, body: &str, tag: &str) -> PushPayload {
    PushPayload {
        title: brief(Some(title), NAME_MAX_CHARS),
        body: brief(Some(body), BODY_MAX_CHARS),
        tag: tag.to_string(),
        data: PushData {
            kind: "alert",
            session_id: None,
            url: "/sessions".to_string(),
            request_id: None,
        },
    }
}

fn notice_push_title(code: &str) -> String {
    match code {
        "model.error" => "Model error",
        "model.rate_limited" => "Rate limited",
        "model.quota_exhausted" => "Usage limit reached",
        "model.auth_failed" => "Authentication failed",
        "model.route.changed" => "Model switched",
        "model.switch_refused" => "Model switch refused",
        "context.too_long" => "Context too long",
        "context.overflow" => "Context almost full",
        "context.compaction" => "Context compaction failed",
        "agent.exited" => "Agent exited",
        "agent.abnormal" => "Agent abnormal",
        "background.task.attention" => "Background task needs attention",
        "background.task.failed" => "Background task failed",
        "background.task.lost" => "Background task lost",
        "subagent.failed" => "Subagent failed",
        "workflow.failed" => "Workflow failed",
        _ => "Notice",
    }
    .to_string()
}

/// The pushes one event calls for, made. `None` when it calls for none.
pub async fn push_for_event(state: &AppState, event: &BerryEvent) -> Option<PushSendResult> {
    let form = PushForm::of(event)?;
    let session = state
        .store
        .get_session(&event.session_id)
        .await
        .ok()
        .flatten()?;
    let message = form.message(&session);
    if message.payload.data.kind == "turn-ended" && !turn_end_pushes(state.config.notify.turn_end) {
        tracing::debug!(
            session_id = %session.id,
            "push not sent: a turn that did not complete is not told of (notify turn_end is off)"
        );
        return None;
    }
    if message.payload.data.kind == "model-error" && !error_is_due(&session.id, now_ms()) {
        tracing::debug!(
            session_id = %session.id,
            "push not sent: this session's last error was pushed a moment ago"
        );
        return None;
    }
    if !message.always && namespace_visible(&session.namespace) {
        tracing::debug!(
            session_id = %session.id,
            kind = message.payload.data.kind,
            "push not sent: a page of the session is on screen"
        );
        return None;
    }
    let result = send_to_namespace(state, Some(&session.namespace), &message.payload).await;
    tracing::info!(
        session_id = %session.id,
        kind = message.payload.data.kind,
        sent = result.sent,
        failed = result.failed,
        "push sent"
    );
    Some(result)
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/push/key", get(key))
        .route(
            "/api/v1/push/subscriptions",
            put(subscribe).delete(unsubscribe),
        )
        .route("/api/v1/push/test", post(test))
}

fn not_configured() -> ApiError {
    ApiError::not_found(
        "push_not_configured",
        "this hub has no VAPID key and sends no Web Push",
    )
}

fn invalid_subscription(message: impl Into<String>) -> ApiError {
    ApiError::bad_request("invalid_push_subscription", message)
}

/// `GET /api/v1/push/key` → `{"publicKey"}`: the key a browser subscribes
/// with.
async fn key(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<PushKeyResponse>, ApiError> {
    require_client(&state, &headers).await?;
    let vapid = vapid_key(&state.config.push).ok_or_else(not_configured)?;
    Ok(Json(PushKeyResponse {
        public_key: public_key(&vapid),
    }))
}

/// `PUT /api/v1/push/subscriptions` `{endpoint, keys: {p256dh, auth}}`:
/// register the browser's subscription under the caller's namespace (an
/// administrator's is `default`), or refresh the one its endpoint already has.
async fn subscribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<PutPushSubscriptionRequest>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    if !state.config.push.enabled() {
        return Err(not_configured());
    }
    let endpoint = req.endpoint.trim();
    if endpoint.is_empty() || endpoint.chars().count() > ENDPOINT_MAX_CHARS {
        return Err(invalid_subscription(format!(
            "endpoint must be 1-{ENDPOINT_MAX_CHARS} characters"
        )));
    }
    let subscription = PushSubscriptionRow {
        endpoint_hash: String::new(),
        endpoint: endpoint.to_string(),
        namespace: String::new(),
        user_id: None,
        p256dh: req.keys.p256dh.trim().to_string(),
        auth: req.keys.auth.trim().to_string(),
        created_at: 0,
        updated_at: 0,
        last_success_at: None,
        failures: 0,
    };
    if let Err(reason) = parts_of(&subscription) {
        return Err(invalid_subscription(reason));
    }
    let namespace = caller.namespace().unwrap_or(DEFAULT_NAMESPACE).to_string();
    state
        .store
        .upsert_push_subscription(
            &namespace,
            caller.user_id(),
            endpoint,
            &subscription.p256dh,
            &subscription.auth,
        )
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({ "ok": true })))
}

/// `DELETE /api/v1/push/subscriptions` `{endpoint}`: forget the browser's
/// subscription. A user forgets only one of their own namespace.
async fn unsubscribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<DeletePushSubscriptionRequest>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let req = parse_json(body)?;
    let removed = state
        .store
        .remove_push_subscription(req.endpoint.trim(), caller.namespace())
        .await
        .map_err(ApiError::from_store)?;
    Ok(Json(json!({ "ok": true, "removed": removed })))
}

/// `POST /api/v1/push/test`: push a test notification to the caller's
/// subscriptions (every namespace's for an administrator) and tell what
/// became of it.
async fn test(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<PushSendResult>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    if !state.config.push.enabled() {
        return Err(not_configured());
    }
    let namespace = effective_namespace(&caller, None);
    let result = send_to_namespace(&state, namespace.as_deref(), &test_message()).await;
    Ok(Json(result))
}

/// `client.visibility {visible}` from a connection: its page is on screen or
/// hidden. An administrator's page counts for every namespace.
pub fn note_connection_visibility(connection: u64, caller: &Caller, visible: bool) {
    note_visibility(connection, caller.namespace().unwrap_or_default(), visible);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::DEFAULT_VAPID_SUBJECT;
    use berry_protocol::event::Channel;
    use berry_protocol::{
        ErrorRecord, PermissionRequestRecord, QuestionRecord, StreamKind, StreamRef,
    };
    use web_push_native::p256::SecretKey;
    use web_push_native::p256::elliptic_curve::Generate;

    fn session() -> SessionRow {
        SessionRow {
            id: "sess_1".to_string(),
            namespace: "default".to_string(),
            machine_id: None,
            tag: None,
            agent: Some("claude".into()),
            model: None,
            cwd: Some("/home/me/project".into()),
            status: "idle".into(),
            title: Some("会话".into()),
            title_locked: false,
            pinned: false,
            pinned_at: None,
            permission_mode: None,
            interaction_mode: None,
            global_pinned: false,
            reasoning_effort: None,
            native_session_id: None,
            native_session_agent: None,
            metadata: None,
            epoch: 1,
            last_seq: 0,
            transcript_seq: 0,
            last_event_at: None,
            last_user_message_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn event(payload: BerryEventPayload) -> BerryEvent {
        BerryEvent::new("evt_1", "sess_1", Channel::default(), payload)
    }

    fn turn_ended(outcome: &str) -> BerryEvent {
        event(BerryEventPayload::TurnEnded {
            outcome: outcome.to_string(),
            stop_reason: None,
            num_turns: None,
            duration_ms: None,
            error: None,

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        })
    }

    fn turn_ended_with(outcome: &str, error: Option<&str>) -> BerryEvent {
        event(BerryEventPayload::TurnEnded {
            outcome: outcome.to_string(),
            stop_reason: None,
            num_turns: None,
            duration_ms: None,
            error: error.map(str::to_string),

            error_id: None,
            error_kind: None,
            exit_code: None,
            signal: None,
        })
    }

    #[test]
    fn a_streaming_delta_and_the_rest_of_a_turn_call_for_no_push() {
        // The kinds that make up nearly every event are turned away from the
        // event alone, before a session is read for them.
        for payload in [
            BerryEventPayload::MessageDelta {
                stream: StreamRef::text("msg_1"),
                offset: 3,
                delta: "a".into(),
                revision: None,
            },
            BerryEventPayload::ThinkingDelta {
                stream: StreamRef {
                    stream_id: "think_1".into(),
                    kind: StreamKind::Reasoning,
                },
                offset: 3,
                delta: "a".into(),
                revision: None,
            },
            BerryEventPayload::TurnStarted {
                trigger: Some("user_prompt".into()),
                started_modes: None,
                model: None,
                attempt: None,
            },
            BerryEventPayload::MessageSettled {
                stream: StreamRef::text("msg_1"),
                item_id: None,
                final_text: "done".into(),
                supersedes_stream_id: None,
            },
        ] {
            let event = event(payload);
            assert!(
                PushForm::of(&event).is_none(),
                "{}",
                event.payload.type_name()
            );
            assert!(message_for(&event, &session()).is_none());
        }
    }

    #[test]
    fn a_completed_turn_is_ready() {
        let session = session();
        let ready = message_for(&turn_ended("completed"), &session).expect("ready");
        assert_eq!(ready.payload.title, "Ready for input");
        assert_eq!(ready.payload.body, "Claude is waiting in 会话");
        assert_eq!(ready.payload.tag, "ready-sess_1");
        assert_eq!(ready.payload.data.kind, "ready");
        assert_eq!(ready.payload.data.url, "/sessions/sess_1");
        assert!(!ready.always);
    }

    #[test]
    fn a_turn_that_did_not_complete_is_pushed_whatever_is_on_screen() {
        let session = session();
        let failed = message_for(
            &turn_ended_with("failed", Some("the gateway answered 502")),
            &session,
        )
        .expect("a failed turn is told of");
        assert_eq!(failed.payload.title, "Turn failed");
        assert_eq!(
            failed.payload.body,
            "Claude — 会话\nthe gateway answered 502"
        );
        assert_eq!(failed.payload.tag, "turn-ended-sess_1");
        assert_eq!(failed.payload.data.kind, "turn-ended");
        assert_eq!(failed.payload.data.url, "/sessions/sess_1");
        assert!(failed.always);

        let cancelled = message_for(&turn_ended_with("cancelled", None), &session)
            .expect("a cancelled turn is told of");
        assert_eq!(cancelled.payload.title, "Turn cancelled");
        assert_eq!(cancelled.payload.body, "Claude — 会话");
        assert_eq!(cancelled.payload.tag, "turn-ended-sess_1");

        let blank = message_for(&turn_ended_with("  ", None), &session).expect("told of");
        assert_eq!(blank.payload.title, "Turn ended");
    }

    #[test]
    fn a_turn_that_did_not_complete_follows_the_notifiers_decision() {
        use crate::notify::TurnEndMode;
        assert!(turn_end_pushes(TurnEndMode::Failed));
        assert!(turn_end_pushes(TurnEndMode::All));
        assert!(!turn_end_pushes(TurnEndMode::Off));
    }

    #[test]
    fn a_question_shows_its_prompt_and_an_error_is_pushed_whatever_is_on_screen() {
        let session = session();
        let question = message_for(
            &event(BerryEventPayload::QuestionRequested {
                question: QuestionRecord {
                    request_id: "req_9".into(),
                    prompt: Some("Which\n  file?".into()),
                    ..QuestionRecord::default()
                },
            }),
            &session,
        )
        .expect("question");
        assert_eq!(question.payload.title, "Claude needs your input");
        assert_eq!(question.payload.body, "Which file?\n会话");
        assert_eq!(question.payload.data.kind, "input-request");
        assert_eq!(question.payload.data.request_id.as_deref(), Some("req_9"));
        assert!(!question.always);

        let error = message_for(
            &event(BerryEventPayload::ErrorOccurred {
                error: ErrorRecord {
                    kind: "usage_limit".into(),
                    message: "sk-never-in-a-push".into(),
                    ..ErrorRecord::default()
                },
            }),
            &session,
        )
        .expect("error");
        assert_eq!(error.payload.title, "Quota exhausted");
        assert_eq!(error.payload.body, "Claude — 会话");
        assert_eq!(error.payload.tag, "model-error-sess_1-evt_1");
        assert!(error.always);
    }

    #[test]
    fn a_permission_names_the_session_and_what_is_asked() {
        let permission = message_for(
            &event(BerryEventPayload::PermissionRequested {
                request: PermissionRequestRecord {
                    request_id: "req_1".into(),
                    kind: Some("approval".into()),
                    title: Some("Run   tests".into()),
                    ..PermissionRequestRecord::default()
                },
            }),
            &session(),
        )
        .expect("permission");
        assert_eq!(permission.payload.title, "Permission requested");
        assert_eq!(permission.payload.body, "会话 · Run tests");
        assert_eq!(permission.payload.data.kind, "permission-request");
        assert_eq!(permission.payload.data.request_id.as_deref(), Some("req_1"));
        assert!(!permission.always);
    }

    #[test]
    fn a_session_is_named_by_its_title_then_its_metadata_then_its_directory() {
        let mut row = session();
        assert_eq!(session_name(&row), "会话");
        row.title = Some("  ".into());
        assert_eq!(session_name(&row), "project");
        row.metadata = Some(serde_json::json!({"name": "Named"}));
        assert_eq!(session_name(&row), "Named");
        row.metadata = Some(serde_json::json!({"summary": {"text": "A summary"}}));
        assert_eq!(session_name(&row), "A summary");
        row.metadata = Some(serde_json::json!({"path": "/work/app/src/"}));
        assert_eq!(session_name(&row), "src");
        row.metadata = None;
        row.cwd = None;
        assert_eq!(session_name(&row), "sess_1");
    }

    #[test]
    fn labels_are_short() {
        assert_eq!(agent_label(Some("claude")), "Claude");
        assert_eq!(agent_label(Some("dsh")), "DSH");
        assert_eq!(agent_label(Some("  ")), "Agent");
        assert_eq!(agent_label(None), "Agent");
        assert_eq!(brief(Some("abc"), 3), "ab…");
        assert_eq!(brief(Some("ab"), 3), "ab");
        assert_eq!(brief(None, 3), "");
        assert_eq!(brief(Some("能\n过"), 2), "能…");
    }

    #[test]
    fn a_visible_page_of_the_namespace_counts_and_an_administrators_counts_for_all() {
        let a = new_connection();
        let b = new_connection();
        note_visibility(a, "default", false);
        assert!(!namespace_visible("default"));
        note_visibility(a, "default", true);
        assert!(namespace_visible("default"));
        assert!(!namespace_visible("other"));
        note_visibility(b, "", true);
        assert!(namespace_visible("other"));
        connection_closed(b);
        assert!(!namespace_visible("other"));
        connection_closed(a);
        assert!(!namespace_visible("default"));
    }

    fn browser_subscription(endpoint: &str) -> (PushSubscriptionRow, SecretKey, [u8; 16]) {
        let secret = SecretKey::generate();
        let auth = [7u8; 16];
        let subscription = PushSubscriptionRow {
            endpoint_hash: "h".into(),
            endpoint: endpoint.to_string(),
            namespace: "default".into(),
            user_id: None,
            p256dh: URL_SAFE_NO_PAD.encode(secret.public_key().to_sec1_bytes()),
            auth: URL_SAFE_NO_PAD.encode(auth),
            created_at: 0,
            updated_at: 0,
            last_success_at: None,
            failures: 0,
        };
        (subscription, secret, auth)
    }

    #[test]
    fn a_request_is_encrypted_to_the_browser_and_signed_by_the_hub() {
        let hub_key = ES256KeyPair::generate();
        let config = PushConfig {
            private_key: Some(URL_SAFE_NO_PAD.encode(hub_key.to_bytes())),
            subject: Some("mailto:admin@example.com".into()),
        };
        let vapid = vapid_key(&config).expect("key pair read back");
        assert_eq!(
            public_key(&vapid),
            URL_SAFE_NO_PAD.encode(hub_key.public_key().public_key().to_bytes_uncompressed())
        );
        let (subscription, browser, auth) =
            browser_subscription("https://push.example.com/send/abc");
        let request = build_request(&config, &vapid, &subscription, "{\"title\":\"hi\"}")
            .expect("request built");
        assert_eq!(request.method(), axum::http::Method::POST);
        assert_eq!(request.uri().to_string(), subscription.endpoint);
        assert_eq!(
            request.headers().get(header::CONTENT_ENCODING).unwrap(),
            "aes128gcm"
        );
        assert_eq!(request.headers().get("TTL").unwrap(), "86400");
        let authorization = request
            .headers()
            .get(header::AUTHORIZATION)
            .unwrap()
            .to_str()
            .unwrap();
        assert!(authorization.starts_with("vapid t="), "{authorization}");
        assert!(
            authorization.ends_with(&format!("k={}", public_key(&vapid))),
            "the hub states its public key"
        );
        let body = web_push_native::decrypt(request.body().clone(), &browser, &auth)
            .expect("the browser decrypts it");
        assert_eq!(body, b"{\"title\":\"hi\"}");
    }

    #[test]
    fn an_error_of_one_session_is_pushed_once_a_minute() {
        let id = "sess_throttled";
        assert!(error_is_due(id, 1_000_000));
        assert!(!error_is_due(id, 1_000_001));
        assert!(!error_is_due(id, 1_059_999));
        assert!(error_is_due(id, 1_060_000));
        assert!(error_is_due("sess_other", 1_060_001));
    }

    #[test]
    fn a_sessionless_alert_push_targets_the_default_namespace() {
        let payload = global_alert_payload(
            "Berry 中枢：runner 离线",
            "机器「主机 B」已离线 2 分钟。",
            "runner-offline:host-b",
        );
        assert_eq!(payload.title, "Berry 中枢：runner 离线");
        assert_eq!(payload.body, "机器「主机 B」已离线 2 分钟。");
        assert_eq!(payload.tag, "runner-offline:host-b");
        assert_eq!(payload.data.kind, "alert");
        assert!(payload.data.session_id.is_none());
        assert_eq!(payload.data.url, "/sessions");
    }

    #[test]
    fn a_key_that_cannot_be_read_is_no_key_and_a_subscription_with_unusable_keys_is_refused() {
        assert!(vapid_key(&PushConfig::default()).is_none());
        assert!(
            vapid_key(&PushConfig {
                private_key: Some("bm90IGtleQ".into()),
                subject: None
            })
            .is_none()
        );
        assert!(!PushConfig::default().enabled());
        assert_eq!(PushConfig::default().subject(), DEFAULT_VAPID_SUBJECT);

        let (mut subscription, _, _) = browser_subscription("not a url");
        assert_eq!(
            parts_of(&subscription).unwrap_err(),
            "endpoint is not a URL"
        );
        (subscription, _, _) = browser_subscription("https://push.example.com/x");
        subscription.p256dh = "bm90IGEgcG9pbnQ".into();
        assert_eq!(
            parts_of(&subscription).unwrap_err(),
            "p256dh is not a public key"
        );
        (subscription, _, _) = browser_subscription("https://push.example.com/x");
        subscription.auth = "c2hvcnQ".into();
        assert_eq!(parts_of(&subscription).unwrap_err(), "auth is not 16 bytes");
    }
}
