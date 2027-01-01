//! Native push plane (Berry 2.2 `2.2-W2-04`): FCM v1 (Android), APNs HTTP/2
//! (iOS) and an optional push relay, with `berry-push-v1` end-to-end payload
//! encryption.
//!
//! Contract: `docs/api/native-companion-contract.md`.
//!
//! - **Encryption**: AES-256-GCM under the device's 32-byte `pushKey` (the hub
//!   stores it at registration; it never leaves the device otherwise).
//!   `envelope = base64(nonce[12] || ciphertext || tag[16])`,
//!   `AAD = ASCII "berry-push-v1"`. The plaintext is the canonical JSON
//!   (recursively sorted keys, no whitespace, absent optionals omitted) of the
//!   data payload (`type`, `sessionId`, `sessionName?`, `url?`, `title`,
//!   `body`, `severity?`, `contractVersion`, `requestId?`). Neither Google /
//!   Apple nor the relay can read the content.
//! - **FCM v1**: direct with a Firebase service account JSON (RS256 OAuth2
//!   assertion → bearer token), or via the relay. Data-only message
//!   `{"berry_v":"1","berry_e":"<envelope>"}`, Android priority HIGH,
//!   `restricted_package_name` configured.
//! - **APNs**: HTTP/2 with an ES256 provider token (`apns-topic`,
//!   `apns-push-type: alert`, `apns-priority: 10`, `apns-expiration: 0`,
//!   `apns-collapse-id`), payload `{"aps":{...},"hapi":{"v":1,"e":"<envelope>"}}`.
//! - **Relay**: `POST {relayUrl}/v1/push` with
//!   `{platform, token, envelope, collapseId?, priority}`; `410` prunes the
//!   device row; `413`/`429`/`501` and transport errors are transient.
//! - **Dead tokens**: FCM `404`/`UNREGISTERED`, APNs `410`/`BadDeviceToken`,
//!   relay `410` delete the device row; transient failures keep it and make
//!   the notice outbox retry.
//!
//! Sends are scoped to the session's namespace and to devices that registered
//! a push key; a visible page of the namespace suppresses non-critical notices
//! (same rule as Web Push).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aes_gcm::aead::consts::U12;
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use berry_protocol::notice_codes::Severity;
use berry_protocol::{NoticeRecord, notice_codes};
use berry_store::{DeviceRow, SessionRow};
use jwt_simple::algorithms::{ECDSAP256KeyPairLike, ES256KeyPair, RS256KeyPair, RSAKeyPairLike};
use jwt_simple::claims::Claims;
use jwt_simple::prelude::Duration as JwtDuration;
use rand::RngCore;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::config::{NativePushConfig, NativePushTransport};
use crate::state::AppState;

/// AAD bound into every `berry-push-v1` envelope.
pub const ENVELOPE_AAD: &[u8] = b"berry-push-v1";
/// Envelope version carried as `berry_v` / `hapi.v`.
pub const ENVELOPE_VERSION: &str = "1";
/// Contract version of the data payload (`contractVersion`).
pub const CONTRACT_VERSION: &str = "1";
/// Encrypted envelope size cap (Base64 bytes) the clients accept.
pub const MAX_ENVELOPE_BASE64_LEN: usize = 3200;
/// Generic alert shown before the client decrypts the real title/body.
pub const GENERIC_TITLE: &str = "Berry Bot";
/// Generic alert body shown before the client decrypts.
pub const GENERIC_BODY: &str = "New activity";
/// Default TTL of an FCM message.
const FCM_TTL: &str = "86400s";
const FCM_SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_FCM_API_BASE: &str = "https://fcm.googleapis.com";
const DEFAULT_APNS_PRODUCTION: &str = "https://api.push.apple.com";
const DEFAULT_APNS_SANDBOX: &str = "https://api.sandbox.push.apple.com";
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// APNs collapse id limit (bytes).
const APNS_COLLAPSE_MAX_BYTES: usize = 64;

/// Outcome of one device send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NativeSendOutcome {
    /// Accepted by the provider / relay.
    Delivered,
    /// The provider says the token is dead: the device row is pruned.
    Unregistered,
    /// Transient failure (network, auth, throttle, 5xx): the row stays and the
    /// notice outbox retries.
    Transient(String),
}

/// Result of one native push fan-out for a notice.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NativePushResult {
    /// Eligible devices (native platform, configured transport, push key).
    pub devices: usize,
    /// Devices the provider / relay accepted.
    pub sent: usize,
    /// Devices that failed transiently.
    pub failed: usize,
    /// Dead tokens pruned.
    pub pruned: usize,
}

impl NativePushResult {
    pub fn delivered(&self) -> bool {
        self.sent > 0
    }
}

// ---------------------------------------------------------------------------
// Canonical JSON + envelope
// ---------------------------------------------------------------------------

/// Canonical JSON: recursively sorted object keys, no whitespace. Absent
/// optional fields are already omitted by the caller's `Value`; numbers and
/// strings serialize through `serde_json` (compact, standard escapes).
pub fn canonical_json(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(*key).unwrap_or_default());
                out.push(':');
                write_canonical(&map[*key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
    }
}

/// Parse a device's `pushKey`: standard padded Base64 of exactly 32 bytes.
pub fn parse_push_key(encoded: &str) -> Result<[u8; 32], String> {
    let trimmed = encoded.trim();
    let raw = STANDARD
        .decode(trimmed.as_bytes())
        .map_err(|_| "pushKey is not valid base64".to_string())?;
    let key: [u8; 32] = raw
        .try_into()
        .map_err(|_| "pushKey must decode to exactly 32 bytes".to_string())?;
    Ok(key)
}

/// Encrypt `plaintext` with an explicit nonce (tests / golden vectors).
pub fn encrypt_envelope_with_nonce(
    push_key: &[u8; 32],
    nonce: &[u8; 12],
    plaintext: &[u8],
) -> Result<String, String> {
    let key = Key::<Aes256Gcm>::from(*push_key);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::<U12>::from(*nonce);
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad: ENVELOPE_AAD,
            },
        )
        .map_err(|_| "envelope encryption failed".to_string())?;
    let mut raw = Vec::with_capacity(12 + ciphertext.len());
    raw.extend_from_slice(nonce.as_slice());
    raw.extend_from_slice(&ciphertext);
    Ok(STANDARD.encode(raw))
}

/// Encrypt `plaintext` with a fresh random 12-byte nonce.
pub fn encrypt_envelope(push_key: &[u8; 32], plaintext: &[u8]) -> Result<String, String> {
    let mut nonce = [0u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut nonce);
    encrypt_envelope_with_nonce(push_key, &nonce, plaintext)
}

/// Decrypt a `berry-push-v1` envelope (tests, diagnostics).
pub fn decrypt_envelope(push_key: &[u8; 32], envelope: &str) -> Result<Vec<u8>, String> {
    let raw = STANDARD
        .decode(envelope.as_bytes())
        .map_err(|_| "envelope is not valid base64".to_string())?;
    if raw.len() < 12 + 16 {
        return Err("envelope is truncated".to_string());
    }
    let mut nonce_bytes = [0u8; 12];
    nonce_bytes.copy_from_slice(&raw[..12]);
    let key = Key::<Aes256Gcm>::from(*push_key);
    let cipher = Aes256Gcm::new(&key);
    let nonce = Nonce::<U12>::from(nonce_bytes);
    cipher
        .decrypt(
            &nonce,
            Payload {
                msg: &raw[12..],
                aad: ENVELOPE_AAD,
            },
        )
        .map_err(|_| "envelope authentication failed".to_string())
}

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

/// Whether a notice is pushed regardless of a visible page (terminal errors
/// and agent crashes), mirroring Web Push (`push::send_notice_push`).
fn notice_is_always(record: &NoticeRecord) -> bool {
    matches!(
        record.code.as_str(),
        "model.error"
            | "model.quota_exhausted"
            | "model.auth_failed"
            | "model.rate_limited"
            | "context.too_long"
            | "context.overflow"
            | "agent.exited"
            | "agent.abnormal"
    ) || matches!(record.severity, Severity::Error | Severity::Critical)
}

fn notice_kind(code: &str) -> &'static str {
    match code {
        "permission.requested" => "permission-request",
        "question.requested" => "input-request",
        "model.error"
        | "model.rate_limited"
        | "model.quota_exhausted"
        | "model.auth_failed"
        | "context.too_long"
        | "context.overflow"
        | "agent.exited"
        | "agent.abnormal" => "model-error",
        _ => "notice",
    }
}

fn severity_wire(severity: Severity) -> Option<&'static str> {
    match severity {
        Severity::Warning => Some("warning"),
        Severity::Error | Severity::Critical => Some("error"),
        _ => None,
    }
}

/// The plaintext data payload of a notice push. Every value is a JSON string
/// and absent optionals are omitted (the mobile decoders read a string map).
pub fn build_native_payload(
    record: &NoticeRecord,
    session: &SessionRow,
    title: &str,
    body: &str,
) -> Value {
    let session_name = crate::push::session_name_for_push(session);
    let mut payload = serde_json::Map::new();
    payload.insert("type".into(), json!(notice_kind(&record.code)));
    payload.insert("sessionId".into(), json!(session.id));
    if !session_name.trim().is_empty() {
        payload.insert("sessionName".into(), json!(session_name));
    }
    payload.insert("url".into(), json!(format!("/sessions/{}", session.id)));
    payload.insert("title".into(), json!(title));
    payload.insert("body".into(), json!(body));
    if let Some(severity) = severity_wire(record.severity) {
        payload.insert("severity".into(), json!(severity));
    }
    payload.insert("contractVersion".into(), json!(CONTRACT_VERSION));
    if let Some(request_id) = record
        .links
        .as_ref()
        .and_then(|links| links.request_id.clone())
    {
        payload.insert("requestId".into(), json!(request_id));
    }
    Value::Object(payload)
}

/// The minimal payload kept when the full one exceeds the envelope cap.
fn minimal_payload(record: &NoticeRecord, session: &SessionRow) -> Value {
    let mut payload = serde_json::Map::new();
    payload.insert("type".into(), json!(notice_kind(&record.code)));
    payload.insert("sessionId".into(), json!(session.id));
    payload.insert("title".into(), json!(GENERIC_TITLE));
    payload.insert("body".into(), json!(GENERIC_BODY));
    payload.insert("contractVersion".into(), json!(CONTRACT_VERSION));
    if let Some(request_id) = record
        .links
        .as_ref()
        .and_then(|links| links.request_id.clone())
    {
        payload.insert("requestId".into(), json!(request_id));
    }
    Value::Object(payload)
}

/// Encrypt the payload for one device key, applying the 3200-byte cap: the
/// full payload first, then the minimal one; failing that the send fails
/// (never truncate ciphertext or action ids).
pub fn envelope_for_device(
    push_key: &[u8; 32],
    full: &Value,
    minimal: &Value,
) -> Result<String, String> {
    let envelope = encrypt_envelope(push_key, canonical_json(full).as_bytes())?;
    if envelope.len() <= MAX_ENVELOPE_BASE64_LEN {
        return Ok(envelope);
    }
    let envelope = encrypt_envelope(push_key, canonical_json(minimal).as_bytes())?;
    if envelope.len() <= MAX_ENVELOPE_BASE64_LEN {
        return Ok(envelope);
    }
    Err("encrypted push payload exceeds the 3200-byte envelope cap".to_string())
}

/// Coalescing id: `<type>-<sessionId>` (or `model-error-<sessionId>-<eventId>`
/// for model errors), truncated to the APNs 64-byte limit.
pub fn collapse_id(record: &NoticeRecord, session: &SessionRow) -> String {
    let kind = notice_kind(&record.code);
    let raw = if kind == "model-error" {
        let event = record
            .source_event_id
            .as_deref()
            .map(|id| format!("-{id}"))
            .unwrap_or_default();
        format!("model-error-{}{event}", session.id)
    } else {
        format!("{kind}-{}", session.id)
    };
    truncate_bytes(&raw, APNS_COLLAPSE_MAX_BYTES)
}

fn truncate_bytes(raw: &str, max: usize) -> String {
    if raw.len() <= max {
        return raw.to_string();
    }
    let mut end = max;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    raw[..end].to_string()
}

// ---------------------------------------------------------------------------
// Transports
// ---------------------------------------------------------------------------

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// `POST {relay}/v1/push`.
pub async fn send_relay(
    client: &reqwest::Client,
    relay_url: &str,
    platform: &str,
    token: &str,
    envelope: &str,
    collapse_id: Option<&str>,
) -> NativeSendOutcome {
    let mut body = json!({
        "platform": platform,
        "token": token,
        "envelope": envelope,
        "priority": 10,
    });
    if let Some(collapse_id) = collapse_id {
        body["collapseId"] = json!(collapse_id);
    }
    let url = format!("{}/v1/push", relay_url.trim_end_matches('/'));
    let response = match client.post(&url).json(&body).send().await {
        Ok(response) => response,
        Err(err) => return NativeSendOutcome::Transient(format!("relay transport error: {err}")),
    };
    let status = response.status();
    if status.is_success() {
        return NativeSendOutcome::Delivered;
    }
    if status.as_u16() == 410 {
        return NativeSendOutcome::Unregistered;
    }
    let text = response.text().await.unwrap_or_default();
    let snippet: String = text.chars().take(200).collect();
    NativeSendOutcome::Transient(format!("relay HTTP {status}: {snippet}"))
}

/// A Firebase service account JSON file.
#[derive(Debug, Clone, Deserialize)]
pub struct FcmServiceAccount {
    pub project_id: String,
    pub client_email: String,
    pub private_key: String,
    #[serde(default)]
    pub token_uri: Option<String>,
}

impl FcmServiceAccount {
    fn token_uri(&self) -> &str {
        self.token_uri
            .as_deref()
            .unwrap_or("https://oauth2.googleapis.com/token")
    }
}

fn fcm_tokens() -> &'static Mutex<HashMap<String, (String, u64)>> {
    static TOKENS: OnceLock<Mutex<HashMap<String, (String, u64)>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Mint (or reuse) the OAuth2 access token for a service account: RS256 JWT
/// assertion → `token_uri` → `{access_token, expires_in}`.
pub async fn fcm_access_token(
    client: &reqwest::Client,
    account: &FcmServiceAccount,
) -> Result<String, String> {
    let cache_key = format!("{}|{}", account.client_email, account.token_uri());
    if let Some((token, expires_at)) = fcm_tokens()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .get(&cache_key)
        .cloned()
        && expires_at > now_secs()
    {
        return Ok(token);
    }
    let key = RS256KeyPair::from_pem(&account.private_key)
        .map_err(|err| format!("FCM service account key is invalid: {err}"))?;
    let claims =
        Claims::with_custom_claims(json!({ "scope": FCM_SCOPE }), JwtDuration::from_secs(3600))
            .with_issuer(account.client_email.clone())
            .with_audience(account.token_uri().to_string());
    let assertion = key
        .sign(claims)
        .map_err(|err| format!("FCM OAuth assertion signing failed: {err}"))?;
    let form = format!(
        "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={assertion}"
    );
    let response = client
        .post(account.token_uri())
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form)
        .send()
        .await
        .map_err(|err| format!("FCM OAuth transport error: {err}"))?;
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        let snippet: String = text.chars().take(200).collect();
        return Err(format!("FCM OAuth HTTP {status}: {snippet}"));
    }
    let value: Value =
        serde_json::from_str(&text).map_err(|_| "FCM OAuth response is not JSON".to_string())?;
    let token = value
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "FCM OAuth response has no access_token".to_string())?
        .to_string();
    let expires_in = value
        .get("expires_in")
        .and_then(Value::as_u64)
        .unwrap_or(3600);
    let expires_at = now_secs() + expires_in.saturating_sub(60);
    fcm_tokens()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(cache_key, (token.clone(), expires_at));
    Ok(token)
}

fn fcm_base(config: &NativePushConfig) -> String {
    config
        .fcm_api_base
        .clone()
        .unwrap_or_else(|| DEFAULT_FCM_API_BASE.to_string())
}

/// Direct FCM v1 send: data-only `{"berry_v":"1","berry_e":envelope}`.
pub async fn send_fcm(
    client: &reqwest::Client,
    config: &NativePushConfig,
    account: &FcmServiceAccount,
    token: &str,
    envelope: &str,
) -> NativeSendOutcome {
    let access_token = match fcm_access_token(client, account).await {
        Ok(token) => token,
        Err(err) => return NativeSendOutcome::Transient(err),
    };
    let url = format!(
        "{}/v1/projects/{}/messages:send",
        fcm_base(config),
        account.project_id
    );
    let body = json!({
        "message": {
            "token": token,
            "data": { "berry_v": ENVELOPE_VERSION, "berry_e": envelope },
            "android": {
                "priority": "HIGH",
                "ttl": FCM_TTL,
                "restricted_package_name": config.fcm_android_package,
            },
        }
    });
    let response = match client
        .post(&url)
        .bearer_auth(&access_token)
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => return NativeSendOutcome::Transient(format!("FCM transport error: {err}")),
    };
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if status.is_success() {
        return NativeSendOutcome::Delivered;
    }
    if fcm_error_is_unregistered(status.as_u16(), &text) {
        return NativeSendOutcome::Unregistered;
    }
    let snippet: String = text.chars().take(200).collect();
    NativeSendOutcome::Transient(format!("FCM HTTP {status}: {snippet}"))
}

fn fcm_error_is_unregistered(status: u16, body: &str) -> bool {
    if status == 404 {
        return true;
    }
    if status != 400 {
        return false;
    }
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    let error = value.get("error");
    let status_name = error
        .and_then(|err| err.get("status"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    if status_name == "NOT_FOUND" {
        return true;
    }
    let details = error
        .and_then(|err| err.get("details"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let has_unregistered = details
        .iter()
        .any(|detail| detail.get("errorCode").and_then(Value::as_str) == Some("UNREGISTERED"));
    if has_unregistered {
        return true;
    }
    error
        .and_then(|err| err.get("message"))
        .and_then(Value::as_str)
        .is_some_and(|message| message.contains("Requested entity was not found"))
}

/// APNs provider-token cache keyed by key id.
fn apns_tokens() -> &'static Mutex<HashMap<String, (String, u64)>> {
    static TOKENS: OnceLock<Mutex<HashMap<String, (String, u64)>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn apns_base(config: &NativePushConfig) -> String {
    if let Some(base) = &config.apns_base_url {
        return base.clone();
    }
    if config.apns_env == "sandbox" {
        DEFAULT_APNS_SANDBOX.to_string()
    } else {
        DEFAULT_APNS_PRODUCTION.to_string()
    }
}

async fn apns_provider_token(key_id: &str, team_id: &str, pem: &str) -> Result<String, String> {
    let cache_key = format!("{key_id}|{team_id}");
    if let Some((token, expires_at)) = apns_tokens()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .get(&cache_key)
        .cloned()
        && expires_at > now_secs()
    {
        return Ok(token);
    }
    let key = ES256KeyPair::from_pem(pem)
        .map_err(|err| format!("APNs key is invalid: {err}"))?
        .with_key_id(key_id);
    // APNs provider tokens must be refreshed at least every hour; 50 minutes
    // leaves room for clock skew.
    let claims = Claims::create(JwtDuration::from_secs(3000)).with_issuer(team_id.to_string());
    let token = key
        .sign(claims)
        .map_err(|err| format!("APNs provider token signing failed: {err}"))?;
    apns_tokens()
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .insert(cache_key, (token.clone(), now_secs() + 2900));
    Ok(token)
}

/// Direct APNs HTTP/2 send.
pub async fn send_apns(
    client: &reqwest::Client,
    config: &NativePushConfig,
    token: &str,
    envelope: &str,
    collapse_id: Option<&str>,
) -> NativeSendOutcome {
    let (Some(key_path), Some(key_id), Some(team_id), Some(bundle_id)) = (
        config.apns_key_p8_path.as_deref(),
        config.apns_key_id.as_deref(),
        config.apns_team_id.as_deref(),
        config.apns_bundle_id.as_deref(),
    ) else {
        return NativeSendOutcome::Transient("APNs is not configured".to_string());
    };
    let pem = match tokio::fs::read_to_string(key_path).await {
        Ok(pem) => pem,
        Err(err) => {
            return NativeSendOutcome::Transient(format!("APNs key file unreadable: {err}"));
        }
    };
    let provider = match apns_provider_token(key_id, team_id, &pem).await {
        Ok(token) => token,
        Err(err) => return NativeSendOutcome::Transient(err),
    };
    let url = format!("{}/3/device/{token}", apns_base(config));
    let body = json!({
        "aps": {
            "mutable-content": 1,
            "alert": { "title": GENERIC_TITLE, "body": GENERIC_BODY },
            "sound": "default",
        },
        "hapi": { "v": ENVELOPE_VERSION, "e": envelope },
    });
    let mut request = client
        .post(&url)
        .header("authorization", format!("bearer {provider}"))
        .header("apns-topic", bundle_id)
        .header("apns-push-type", "alert")
        .header("apns-priority", "10")
        .header("apns-expiration", "0");
    if let Some(collapse_id) = collapse_id {
        request = request.header("apns-collapse-id", collapse_id);
    }
    let response = match request.json(&body).send().await {
        Ok(response) => response,
        Err(err) => return NativeSendOutcome::Transient(format!("APNs transport error: {err}")),
    };
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if status.is_success() {
        return NativeSendOutcome::Delivered;
    }
    if status.as_u16() == 410 {
        return NativeSendOutcome::Unregistered;
    }
    if status.as_u16() == 400 {
        let reason = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|value| {
                value
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_default();
        if matches!(
            reason.as_str(),
            "BadDeviceToken" | "Unregistered" | "DeviceTokenNotForTopic"
        ) {
            return NativeSendOutcome::Unregistered;
        }
    }
    let snippet: String = text.chars().take(200).collect();
    NativeSendOutcome::Transient(format!("APNs HTTP {status}: {snippet}"))
}

// ---------------------------------------------------------------------------
// Fan-out
// ---------------------------------------------------------------------------

fn eligible_transport(config: &NativePushConfig, platform: &str) -> NativePushTransport {
    match platform {
        "android" => config.android_transport(),
        "ios" => config.ios_transport(),
        _ => NativePushTransport::Off,
    }
}

/// Push one notice to the native devices of the session's namespace.
///
/// Returns an error only when every attempted device failed transiently (the
/// notice outbox then retries). No eligible device (or suppressed by a
/// visible page) is `Ok(NativePushResult::default())` — the planner records
/// the channel as having no receiver.
pub async fn send_notice_push(
    state: &AppState,
    record: &NoticeRecord,
    session: &SessionRow,
    title: &str,
    body: &str,
) -> Result<NativePushResult, String> {
    let config = &state.config.native_push;
    if !config.enabled() {
        return Ok(NativePushResult::default());
    }
    if !notice_is_always(record) && crate::push::namespace_visible(&session.namespace) {
        return Ok(NativePushResult::default());
    }
    let devices = state
        .store
        .list_native_devices_for_namespace(&session.namespace)
        .await
        .map_err(|err| err.to_string())?;
    let eligible: Vec<DeviceRow> = devices
        .into_iter()
        .filter(|device| {
            eligible_transport(config, &device.platform) != NativePushTransport::Off
                && device
                    .push_key
                    .as_deref()
                    .is_some_and(|key| parse_push_key(key).is_ok())
        })
        .collect();
    if eligible.is_empty() {
        return Ok(NativePushResult::default());
    }

    let client = reqwest::Client::builder()
        .timeout(SEND_TIMEOUT)
        .build()
        .map_err(|err| format!("native push HTTP client: {err}"))?;
    let full = build_native_payload(record, session, title, body);
    let minimal = minimal_payload(record, session);
    let collapse = collapse_id(record, session);

    let fcm_account = match config.android_transport() {
        NativePushTransport::Fcm => {
            let Some(path) = config.fcm_service_account_path.as_deref() else {
                return Err("FCM service account path missing".to_string());
            };
            let raw = tokio::fs::read_to_string(path)
                .await
                .map_err(|err| format!("FCM service account unreadable: {err}"))?;
            Some(
                serde_json::from_str::<FcmServiceAccount>(&raw)
                    .map_err(|err| format!("FCM service account invalid: {err}"))?,
            )
        }
        _ => None,
    };

    let mut result = NativePushResult {
        devices: eligible.len(),
        ..NativePushResult::default()
    };
    let mut last_error: Option<String> = None;
    for device in eligible {
        let Ok(key) = parse_push_key(device.push_key.as_deref().unwrap_or_default()) else {
            continue;
        };
        let envelope = match envelope_for_device(&key, &full, &minimal) {
            Ok(envelope) => envelope,
            Err(err) => {
                result.failed += 1;
                last_error = Some(err);
                continue;
            }
        };
        let transport = eligible_transport(config, &device.platform);
        let outcome = match transport {
            NativePushTransport::Relay => {
                let Some(relay_url) = config.relay_url.as_deref() else {
                    continue;
                };
                send_relay(
                    &client,
                    relay_url,
                    &device.platform,
                    &device.push_token,
                    &envelope,
                    Some(&collapse),
                )
                .await
            }
            NativePushTransport::Fcm => match fcm_account.as_ref() {
                Some(account) => {
                    send_fcm(&client, config, account, &device.push_token, &envelope).await
                }
                None => NativeSendOutcome::Transient("FCM is not configured".to_string()),
            },
            NativePushTransport::Apns => {
                send_apns(
                    &client,
                    config,
                    &device.push_token,
                    &envelope,
                    Some(&collapse),
                )
                .await
            }
            NativePushTransport::Off => continue,
        };
        match outcome {
            NativeSendOutcome::Delivered => result.sent += 1,
            NativeSendOutcome::Unregistered => {
                result.pruned += 1;
                if let Err(err) = state.store.delete_device(&device.id, None).await {
                    tracing::warn!(error = %err, device_id = %device.id, "failed to prune dead push device");
                }
            }
            NativeSendOutcome::Transient(err) => {
                result.failed += 1;
                last_error = Some(err);
            }
        }
    }
    if result.sent == 0 && result.failed > 0 {
        return Err(last_error.unwrap_or_else(|| "native push failed".to_string()));
    }
    Ok(result)
}

/// `notice_codes::spec(record.code).channels` has a push channel — used by
/// the planner to decide whether native push applies at all.
pub fn notice_wants_push(record: &NoticeRecord) -> bool {
    notice_codes::spec(&record.code)
        .channels
        .contains(notice_codes::ChannelMask::PUSH)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::State as AxumState;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::post;
    use axum::{Json, Router};
    use std::sync::Arc;

    fn test_session() -> SessionRow {
        SessionRow {
            id: "s1".to_string(),
            namespace: "default".to_string(),
            machine_id: None,
            tag: None,
            agent: Some("claude".into()),
            model: None,
            cwd: Some("/home/me/project".into()),
            status: "idle".into(),
            title: Some("My session".into()),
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

    fn test_notice() -> NoticeRecord {
        let mut record = NoticeRecord {
            notice_id: "ntc_1".to_string(),
            code: "permission.requested".to_string(),
            raw_code: None,
            category: berry_protocol::NoticeFamily::Alert,
            topic: berry_protocol::NoticeTopic::Permission,
            severity: Severity::Warning,
            lifecycle: berry_protocol::NoticeLifecycle::Instant,
            scope: berry_protocol::NoticeScope::default(),
            actor: berry_protocol::NoticeActor::Hub,
            model: None,
            links: None,
            data: None,
            message: Some("Allow Bash?".to_string()),
            title: Some("Permission needed".to_string()),
            i18n_key: None,
            params: None,
            in_transcript: true,
            counts_as_unread: true,
            created_at: 1,
            updated_at: 1,
            anchor_seq: None,
            source_event_id: None,
        };
        record.links = Some(berry_protocol::NoticeLinks {
            request_id: Some("req_1".to_string()),
            ..Default::default()
        });
        record
    }

    #[test]
    fn golden_vector_envelope_matches_the_contract() {
        // shared/fixtures/push/envelope-v1.json
        let key: [u8; 32] = std::array::from_fn(|i| i as u8);
        let nonce: [u8; 12] = std::array::from_fn(|i| i as u8);
        let plaintext = r#"{"body":"Ready for input","contractVersion":"1","sessionId":"s1","title":"HAPI","type":"ready"}"#;
        let envelope = encrypt_envelope_with_nonce(&key, &nonce, plaintext.as_bytes()).unwrap();
        assert_eq!(
            envelope,
            "AAECAwQFBgcICQoLPCC0dKGc4CGvE/Lq1ZBYC+ykp12eCyoIGkvH5nIHdMBgc9qqyrNh8RvKXdeqtgoUzCoF/im/zLR28wgjOpDEzNweshOnvUNDJnbiL7/GLMQa/rASE0FpSo+Y/6gB0sRMbo1oomDA2b2S7O98BGGH"
        );
        assert_eq!(
            decrypt_envelope(&key, &envelope).unwrap(),
            plaintext.as_bytes()
        );
    }

    #[test]
    fn canonical_json_sorts_keys_recursively_without_whitespace() {
        let value = json!({
            "z": 1,
            "a": {"b": [true, {"y": "x", "c": null}], "A": "upper"},
            "m": "héllo"
        });
        assert_eq!(
            canonical_json(&value),
            r#"{"a":{"A":"upper","b":[true,{"c":null,"y":"x"}]},"m":"héllo","z":1}"#
        );
    }

    #[test]
    fn payload_is_flat_strings_with_expected_fields() {
        let payload = build_native_payload(
            &test_notice(),
            &test_session(),
            "Permission needed",
            "Allow Bash?",
        );
        assert_eq!(payload["type"], "permission-request");
        assert_eq!(payload["sessionId"], "s1");
        assert_eq!(payload["sessionName"], "My session");
        assert_eq!(payload["url"], "/sessions/s1");
        assert_eq!(payload["title"], "Permission needed");
        assert_eq!(payload["body"], "Allow Bash?");
        assert_eq!(payload["severity"], "warning");
        assert_eq!(payload["contractVersion"], "1");
        assert_eq!(payload["requestId"], "req_1");
        assert!(payload.as_object().unwrap().values().all(Value::is_string));
        // Round-trip through the envelope: decrypt → parse → same fields.
        let key = [7u8; 32];
        let envelope = envelope_for_device(
            &key,
            &payload,
            &minimal_payload(&test_notice(), &test_session()),
        )
        .unwrap();
        let raw = decrypt_envelope(&key, &envelope).unwrap();
        let parsed: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(parsed["requestId"], "req_1");
    }

    #[test]
    fn payload_over_cap_falls_back_to_the_minimal_form() {
        let long = "x".repeat(4000);
        let payload = build_native_payload(&test_notice(), &test_session(), "t", &long);
        let key = [9u8; 32];
        let envelope = envelope_for_device(
            &key,
            &payload,
            &minimal_payload(&test_notice(), &test_session()),
        )
        .unwrap();
        assert!(envelope.len() <= MAX_ENVELOPE_BASE64_LEN);
        let raw = decrypt_envelope(&key, &envelope).unwrap();
        let parsed: Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(parsed["title"], GENERIC_TITLE);
        assert_eq!(parsed["body"], GENERIC_BODY);
        assert_eq!(parsed["type"], "permission-request");
        assert_eq!(parsed["requestId"], "req_1");
    }

    #[test]
    fn push_key_validation_requires_32_bytes() {
        let good = STANDARD.encode([1u8; 32]);
        assert!(parse_push_key(&good).is_ok());
        let short = STANDARD.encode([1u8; 16]);
        assert!(parse_push_key(&short).is_err());
        assert!(parse_push_key("not base64!!").is_err());
    }

    #[test]
    fn collapse_id_is_type_and_session_capped_at_64_bytes() {
        let mut record = test_notice();
        record.code = "model.error".to_string();
        record.source_event_id = Some("evt_1".to_string());
        let id = collapse_id(&record, &test_session());
        assert_eq!(id, "model-error-s1-evt_1");
        let long_session = SessionRow {
            id: "s".repeat(100),
            ..test_session()
        };
        assert!(collapse_id(&test_notice(), &long_session).len() <= 64);
    }

    #[test]
    fn transports_resolve_from_configuration() {
        let mut config = NativePushConfig::default();
        assert!(!config.enabled());
        config.relay_url = Some("https://push.example".to_string());
        assert_eq!(config.android_transport(), NativePushTransport::Relay);
        assert_eq!(config.ios_transport(), NativePushTransport::Off);
        config.ios_mode = "relay".to_string();
        assert_eq!(config.ios_transport(), NativePushTransport::Relay);
        config.android_mode = "off".to_string();
        assert_eq!(config.android_transport(), NativePushTransport::Off);
        config.fcm_service_account_path = Some("/tmp/sa.json".to_string());
        config.android_mode = "fcm".to_string();
        assert_eq!(config.android_transport(), NativePushTransport::Fcm);
    }

    async fn spawn_mock(router: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn relay_delivers_prunes_and_retries() {
        #[derive(Clone)]
        struct Mock(Arc<Mutex<Vec<(Value, String)>>>);
        let seen: Arc<Mutex<Vec<(Value, String)>>> = Arc::new(Mutex::new(Vec::new()));
        let mock = Mock(seen.clone());
        let router = Router::new()
            .route(
                "/v1/push",
                post(
                    |AxumState(mock): AxumState<Mock>, Json(body): Json<Value>| async move {
                        let token = body["token"].as_str().unwrap_or_default().to_string();
                        mock.0.lock().unwrap().push((body, token.clone()));
                        match token.as_str() {
                            "tok-ok" => (StatusCode::OK, Json(json!({"ok": true}))).into_response(),
                            "tok-gone" => (
                                StatusCode::GONE,
                                Json(json!({"ok": false, "code": "unregistered"})),
                            )
                                .into_response(),
                            "tok-throttled" => {
                                (StatusCode::TOO_MANY_REQUESTS, Json(json!({}))).into_response()
                            }
                            _ => {
                                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({}))).into_response()
                            }
                        }
                    },
                ),
            )
            .with_state(mock);
        let base = spawn_mock(router).await;
        let client = reqwest::Client::new();

        let delivered = send_relay(&client, &base, "android", "tok-ok", "ENV", Some("c-1")).await;
        assert_eq!(delivered, NativeSendOutcome::Delivered);
        {
            let seen = seen.lock().unwrap();
            assert_eq!(seen[0].0["platform"], "android");
            assert_eq!(seen[0].0["envelope"], "ENV");
            assert_eq!(seen[0].0["priority"], 10);
            assert_eq!(seen[0].0["collapseId"], "c-1");
        }
        assert_eq!(
            send_relay(&client, &base, "ios", "tok-gone", "ENV", None).await,
            NativeSendOutcome::Unregistered
        );
        assert!(matches!(
            send_relay(&client, &base, "android", "tok-throttled", "ENV", None).await,
            NativeSendOutcome::Transient(_)
        ));
    }

    #[tokio::test]
    async fn fcm_mints_oauth_token_and_sends_data_only_message() {
        #[derive(Clone)]
        struct Mock(Arc<Mutex<Vec<(String, Value)>>>);
        let seen: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let mock = Mock(seen.clone());
        let router = Router::new()
            .route(
                "/token",
                post(|AxumState(_): AxumState<Mock>, body: String| async move {
                    assert!(body.contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer"));
                    assert!(body.contains("assertion="));
                    Json(json!({"access_token": "fcm-access", "expires_in": 3600}))
                }),
            )
            .route(
                "/v1/projects/proj-1/messages:send",
                post(
                    |AxumState(mock): AxumState<Mock>, headers: HeaderMap, Json(body): Json<Value>| async move {
                        let auth = headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default()
                            .to_string();
                        let token = body["message"]["token"].as_str().unwrap_or_default().to_string();
                        mock.0.lock().unwrap().push((auth, body));
                        match token.as_str() {
                            "tok-dead" => (
                                StatusCode::NOT_FOUND,
                                Json(json!({"error": {"status": "NOT_FOUND", "message": "Requested entity was not found."}})),
                            )
                                .into_response(),
                            _ => (StatusCode::OK, Json(json!({"name": "projects/proj-1/messages/1"}))).into_response(),
                        }
                    },
                ),
            )
            .with_state(mock);
        let base = spawn_mock(router).await;

        // Generate a throwaway RSA key in PKCS#8 PEM for the service account.
        let key = RS256KeyPair::generate(2048).unwrap();
        let pem = key.to_pem().unwrap();
        let account = FcmServiceAccount {
            project_id: "proj-1".to_string(),
            client_email: "svc@proj-1.iam.gserviceaccount.com".to_string(),
            private_key: pem,
            token_uri: Some(format!("{base}/token")),
        };
        let config = NativePushConfig {
            fcm_api_base: Some(base.clone()),
            fcm_android_package: "com.berry.bot".to_string(),
            ..Default::default()
        };
        let client = reqwest::Client::new();

        let outcome = send_fcm(&client, &config, &account, "tok-live", "ENV").await;
        assert_eq!(outcome, NativeSendOutcome::Delivered);
        {
            let seen = seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].0, "Bearer fcm-access");
            let message = &seen[0].1["message"];
            assert_eq!(message["data"]["berry_v"], "1");
            assert_eq!(message["data"]["berry_e"], "ENV");
            assert_eq!(message["android"]["priority"], "HIGH");
            assert_eq!(
                message["android"]["restricted_package_name"],
                "com.berry.bot"
            );
            assert!(message.get("notification").is_none());
        }
        assert_eq!(
            send_fcm(&client, &config, &account, "tok-dead", "ENV").await,
            NativeSendOutcome::Unregistered
        );
    }

    #[tokio::test]
    async fn apns_sends_alert_with_encrypted_hapi_payload() {
        #[derive(Clone)]
        struct Mock(Arc<Mutex<Vec<(HeaderMap, Value)>>>);
        let seen: Arc<Mutex<Vec<(HeaderMap, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let mock = Mock(seen.clone());
        let router = Router::new()
            .route(
                "/3/device/{token}",
                post(
                    |AxumState(mock): AxumState<Mock>,
                     axum::extract::Path(token): axum::extract::Path<String>,
                     headers: HeaderMap,
                     Json(body): Json<Value>| async move {
                        mock.0.lock().unwrap().push((headers, body));
                        match token.as_str() {
                            "dead-token" => {
                                (StatusCode::GONE, Json(json!({"reason": "Unregistered"})))
                                    .into_response()
                            }
                            _ => (StatusCode::OK, Json(json!({}))).into_response(),
                        }
                    },
                ),
            )
            .with_state(mock);
        let base = spawn_mock(router).await;
        let dir = std::env::temp_dir();
        let key_path = dir.join(format!("berry-apns-test-{}.p8", std::process::id()));
        let key = ES256KeyPair::generate();
        std::fs::write(&key_path, key.to_pem().unwrap()).unwrap();
        let config = NativePushConfig {
            ios_mode: "apns".to_string(),
            apns_key_p8_path: Some(key_path.to_string_lossy().to_string()),
            apns_key_id: Some("KEYID12345".to_string()),
            apns_team_id: Some("TEAMID1234".to_string()),
            apns_bundle_id: Some("com.berry.bot".to_string()),
            apns_base_url: Some(base.clone()),
            ..Default::default()
        };
        let client = reqwest::Client::new();

        let outcome = send_apns(&client, &config, "live-token", "ENV", Some("c-1")).await;
        assert_eq!(outcome, NativeSendOutcome::Delivered);
        {
            let seen = seen.lock().unwrap();
            let (headers, body) = &seen[0];
            let auth = headers.get("authorization").unwrap().to_str().unwrap();
            assert!(auth.starts_with("bearer "));
            assert_eq!(headers.get("apns-topic").unwrap(), "com.berry.bot");
            assert_eq!(headers.get("apns-push-type").unwrap(), "alert");
            assert_eq!(headers.get("apns-priority").unwrap(), "10");
            assert_eq!(headers.get("apns-expiration").unwrap(), "0");
            assert_eq!(headers.get("apns-collapse-id").unwrap(), "c-1");
            assert_eq!(body["aps"]["mutable-content"], 1);
            assert_eq!(body["aps"]["alert"]["title"], GENERIC_TITLE);
            assert_eq!(body["hapi"]["v"], "1");
            assert_eq!(body["hapi"]["e"], "ENV");
        }
        assert_eq!(
            send_apns(&client, &config, "dead-token", "ENV", None).await,
            NativeSendOutcome::Unregistered
        );
        let _ = std::fs::remove_file(&key_path);
    }
}
