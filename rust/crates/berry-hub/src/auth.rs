//! Bearer token authentication: static admin tokens, persisted user tokens,
//! password hashing (argon2) and the [`Caller`] authorization model.
//!
//! Credential resolution:
//! - the configured static `BERRY_CLIENT_TOKEN` / `BERRY_HUB_TOKEN` maps to
//!   [`Caller::Admin`] and may access every namespace (backwards compatible
//!   with M1/M2 clients and tests);
//! - a token found in `auth_tokens` (unrevoked, unexpired, `subject_kind =
//!   "user"`) maps to [`Caller::User`], scoped to that user's namespace;
//! - anything else is 401. An unconfigured static token never weakens this.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use argon2::Argon2;
use argon2::password_hash::{
    PasswordHash, PasswordHasher, PasswordVerifier, SaltString, rand_core::OsRng,
};
use axum::http::{HeaderMap, StatusCode, header::AUTHORIZATION};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use berry_store::{MachineRow, SessionRow};
use rand::RngCore;
use sha2::{Digest, Sha256};

use crate::error::ApiError;
use crate::state::{AppState, now_ms};

/// Constant-time byte comparison (XOR-accumulate). Lengths must match.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Check a provided token against the configured token. An unconfigured
/// (missing or empty) expected token never matches: endpoints must deny.
pub fn token_matches(expected: Option<&str>, provided: Option<&str>) -> bool {
    match (expected, provided) {
        (Some(exp), Some(got)) if !exp.is_empty() && !got.is_empty() => {
            constant_time_eq(exp.as_bytes(), got.as_bytes())
        }
        _ => false,
    }
}

/// Extract a Bearer token from the `Authorization` header.
pub fn bearer_from_headers(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, rest) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

/// Lowercase hex SHA-256 of `input` (the only form tokens are stored in).
pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(digest)
}

/// Generate a bearer token: 32 random bytes, hex encoded (64 chars).
pub fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// Hash a password with argon2 (default parameters, random salt).
pub fn hash_password(password: &str) -> Result<String, String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|err| err.to_string())
}

/// Verify a password against a stored argon2 PHC string. Malformed hashes
/// simply fail verification.
pub fn verify_password(password: &str, password_hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(password_hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

fn dummy_password_hash() -> Option<&'static str> {
    static DUMMY_HASH: OnceLock<Option<String>> = OnceLock::new();
    DUMMY_HASH
        .get_or_init(|| hash_password("berry-dummy-password").ok())
        .as_deref()
}

/// Eagerly compute the constant dummy password hash. Called at hub startup so
/// the first unknown-user login pays exactly one Argon2 verification (the same
/// as a wrong-password login), keeping response timing uniform.
pub fn warm_password_dummy() {
    let _ = dummy_password_hash();
}

/// Verify a login attempt against an optional stored password hash. When the
/// user is unknown (or has no password hash) a dummy Argon2 verification runs
/// against the constant dummy hash so the response time matches a wrong
/// password attempt (no username-existence timing oracle).
pub fn verify_password_with_dummy(password: &str, password_hash: Option<&str>) -> bool {
    let Some(password_hash) = password_hash else {
        if let Some(dummy) = dummy_password_hash() {
            let _ = verify_password(password, dummy);
        }
        return false;
    };
    verify_password(password, password_hash)
}

/// Prune expired buckets lazily once the map grows past this many entries.
const RATE_LIMIT_PRUNE_THRESHOLD: usize = 1024;

#[derive(Debug, Clone, Copy)]
struct RateBucket {
    window_start_ms: i64,
    count: u64,
}

/// In-process fixed-window rate limiter for authentication endpoints
/// (`login` / `register`), keyed by action + username (case-folded and hashed
/// so buckets cannot grow with attacker-controlled username length). Successful
/// and failed attempts both consume budget. Exceeding `max` inside one window
/// yields 429 `too_many_requests` (with `Retry-After`).
#[derive(Debug)]
pub struct AuthRateLimiter {
    max: u64,
    window_ms: u64,
    buckets: Mutex<HashMap<String, RateBucket>>,
}

impl AuthRateLimiter {
    pub fn new(max: u64, window_ms: u64) -> Self {
        Self {
            max: max.max(1),
            window_ms: window_ms.max(1),
            buckets: Mutex::new(HashMap::new()),
        }
    }

    fn bucket_key(action: &str, username: &str) -> String {
        // MySQL's default collation matches usernames case-insensitively;
        // fold the same way for the limiter key and hash to bound key length.
        format!(
            "{action}:{}",
            sha256_hex(username.trim().to_lowercase().as_str())
        )
    }

    /// Count one attempt for `(action, username)` against the current clock.
    pub fn check(&self, action: &str, username: &str) -> Result<(), ApiError> {
        self.check_at(action, username, now_ms())
    }

    /// Deterministic-clock variant of [`AuthRateLimiter::check`] (tests).
    pub fn check_at(&self, action: &str, username: &str, now: i64) -> Result<(), ApiError> {
        let key = Self::bucket_key(action, username);
        let window_ms = self.window_ms.min(i64::MAX as u64) as i64;
        let mut buckets = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if buckets.len() > RATE_LIMIT_PRUNE_THRESHOLD {
            buckets.retain(|_, bucket| now.saturating_sub(bucket.window_start_ms) < window_ms);
        }
        let bucket = buckets.entry(key).or_insert(RateBucket {
            window_start_ms: now,
            count: 0,
        });
        if now.saturating_sub(bucket.window_start_ms) >= window_ms {
            bucket.window_start_ms = now;
            bucket.count = 0;
        }
        if bucket.count >= self.max {
            let elapsed = now.saturating_sub(bucket.window_start_ms).max(0);
            let remaining_ms = (window_ms - elapsed).max(1) as u64;
            let retry_after_secs = remaining_ms.div_ceil(1000).max(1);
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "too_many_requests",
                "too many authentication attempts; try again later",
            )
            .with_retry_after(retry_after_secs));
        }
        bucket.count += 1;
        Ok(())
    }
}

/// Who is making a request.
/// What a bot's session token may be taken for: the scopes of an `auth_tokens`
/// row whose subject is a session (see [`Caller::session_id`]).
pub const SESSION_TOKEN_SCOPES: &str = "bot-tools";
/// What the token of an ordinary session's tools may be taken for: to rename
/// the session it is, on the one route that serves it (`session_tools`) —
/// every other way in refuses it ([`refuse_session_tools`]).
pub const SESSION_TOOLS_SCOPES: &str = "session-tools";
/// What a worker session's token may be taken for: strictly scoped to
/// `SessionKind::Worker` capabilities (Berry 2.1 P1 / `2.1-W0-01`).
pub const WORKER_TOOLS_SCOPES: &str = "worker-tools";

/// Whether a caller's scopes are those of a session calling for itself, with
/// any agent tool token kind.
fn is_session_scopes(scopes: &str) -> bool {
    scopes == SESSION_TOKEN_SCOPES
        || scopes == SESSION_TOOLS_SCOPES
        || scopes == WORKER_TOOLS_SCOPES
}

/// Refuse the token of a session's tools everywhere but its own route: it is
/// no credential for anything else, as if none had been sent.
pub fn refuse_session_tools(caller: Caller) -> Result<Caller, ApiError> {
    if caller.is_session_tools() {
        Err(ApiError::forbidden(
            "session_tools_only",
            "this token is for the session's own tools only",
        ))
    } else {
        Ok(caller)
    }
}

/// Refuse ALL agent tool tokens (`session-tools`, `bot-tools`, `worker-tools`)
/// on human-only routes, WS sockets, and host PTY terminal (Berry 2.1 P1 / `2.1-W0-01`).
pub fn refuse_tool_tokens(caller: Caller) -> Result<Caller, ApiError> {
    if caller.is_session_tools() || caller.is_bot_tools() || caller.is_worker_tools() {
        Err(ApiError::forbidden(
            "tool_token_forbidden",
            "agent tool tokens cannot access this route",
        ))
    } else {
        Ok(caller)
    }
}

/// Allow human callers and `bot-tools` tokens on the explicit Bot Home
/// allowlist, while still refusing `session-tools` and `worker-tools`.
pub fn refuse_non_bot_tools(caller: Caller) -> Result<Caller, ApiError> {
    if caller.is_session_tools() || caller.is_worker_tools() {
        Err(ApiError::forbidden(
            "session_tools_only",
            "this token is not permitted on bot-scoped routes",
        ))
    } else {
        Ok(caller)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Caller {
    /// Static admin token (`BERRY_CLIENT_TOKEN` / `BERRY_HUB_TOKEN`): all
    /// namespaces, no backing user row.
    Admin,
    /// A valid logged-in user token from `auth_tokens`: scoped to the user's
    /// own namespace.
    User {
        user_id: String,
        namespace: String,
        scopes: String,
        token_id: String,
    },
}

impl Caller {
    pub fn is_admin(&self) -> bool {
        matches!(self, Caller::Admin)
    }

    /// The caller's namespace (`None` for admin = unrestricted).
    pub fn namespace(&self) -> Option<&str> {
        match self {
            Caller::Admin => None,
            Caller::User { namespace, .. } => Some(namespace.as_str()),
        }
    }

    pub fn scopes(&self) -> &str {
        match self {
            Caller::Admin => "admin",
            Caller::User { scopes, .. } => scopes.as_str(),
        }
    }

    pub fn user_id(&self) -> Option<&str> {
        match self {
            Caller::Admin => None,
            Caller::User { user_id, .. } => Some(user_id.as_str()),
        }
    }

    pub fn token_id(&self) -> Option<&str> {
        match self {
            Caller::Admin => None,
            Caller::User { token_id, .. } => Some(token_id.as_str()),
        }
    }

    pub fn can_access_namespace(&self, namespace: &str) -> bool {
        match self {
            Caller::Admin => true,
            Caller::User { namespace: own, .. } => own == namespace,
        }
    }

    /// The session this caller is: a session calling with its own token (a
    /// token of subject kind `session`, scopes `bot-tools` or
    /// `session-tools`) — the hub's way of telling what a session wrote from
    /// what its owner did.
    pub fn session_id(&self) -> Option<&str> {
        match self {
            Caller::Admin => None,
            Caller::User {
                user_id, scopes, ..
            } => is_session_scopes(scopes)
                .then(|| user_id.strip_prefix("session:"))
                .flatten(),
        }
    }

    /// A caller with the token of an ordinary session's tools: it may rename
    /// itself and nothing more.
    pub fn is_session_tools(&self) -> bool {
        self.scopes() == SESSION_TOOLS_SCOPES
    }

    /// A caller with a bot's token: the home chat's tools are its own.
    pub fn is_bot_tools(&self) -> bool {
        self.scopes() == SESSION_TOKEN_SCOPES
    }

    /// A caller with a worker session's token (`SessionKind::Worker`).
    pub fn is_worker_tools(&self) -> bool {
        self.scopes() == WORKER_TOOLS_SCOPES
    }

    pub fn can_access_session(&self, session: &SessionRow) -> bool {
        self.can_access_namespace(&session.namespace)
    }

    pub fn can_access_machine(&self, machine: &MachineRow) -> bool {
        self.can_access_namespace(&machine.namespace)
    }
}

/// Reject non-admin callers with 403 `forbidden` (used by admin-only
/// auxiliary routes).
pub fn require_admin(caller: &Caller) -> Result<(), ApiError> {
    if caller.is_admin() {
        Ok(())
    } else {
        Err(ApiError::forbidden(
            "forbidden",
            "admin token required for this endpoint",
        ))
    }
}

/// Verify a legacy Berry/Hapi HS256 JWT (`{uid, ns, iat, exp}`) signed by the
/// old TS hub's `jwt-secret.json`. Used only during the old-Web migration so
/// browsers that still hold an old Web JWT do not loop on 401 against the Rust
/// hub. Enabled by `BERRY_LEGACY_JWT_SECRET_FILE` (optional).
fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        let d = Sha256::digest(key);
        k[..32].copy_from_slice(&d);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

fn legacy_jwt_secret() -> Option<Vec<u8>> {
    let path = std::env::var("BERRY_LEGACY_JWT_SECRET_FILE").ok()?;
    let path = path.trim();
    if path.is_empty() {
        return None;
    }
    // Cache parsed secret by configured file path to avoid synchronous disk
    // reads on every incoming JWT request (Berry 2.1 `2.1-W0-01`).
    type CachedLegacySecret = Option<(String, Option<Vec<u8>>)>;
    static CACHE: OnceLock<Mutex<CachedLegacySecret>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock()
        && let Some((cached_path, cached_secret)) = guard.as_ref()
        && cached_path == path
    {
        return cached_secret.clone();
    }
    let loaded = (|| {
        let raw = std::fs::read_to_string(path).ok()?;
        let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
        let b64 = value.get("secretBase64")?.as_str()?;
        STANDARD.decode(b64).ok()
    })();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((path.to_string(), loaded.clone()));
    }
    loaded
}

/// Verified claims of a legacy HS256 JWT (downgraded to a scoped user,
/// never admin — `2.2-W0-02`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyJwtClaims {
    pub user_id: String,
    pub namespace: String,
}

fn legacy_jwt_claims_with_secret(token: &str, secret: &[u8]) -> Option<LegacyJwtClaims> {
    let mut parts = token.split('.');
    let (Some(header_b64), Some(payload_b64), Some(sig_b64), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    let header_raw = URL_SAFE_NO_PAD.decode(header_b64).ok()?;
    let header = serde_json::from_slice::<serde_json::Value>(&header_raw).ok()?;
    if header.get("alg").and_then(|v| v.as_str()) != Some("HS256") {
        return None;
    }
    let sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
    let signing_input = format!("{header_b64}.{payload_b64}");
    let expected = hmac_sha256(secret, signing_input.as_bytes());
    if !constant_time_eq(&sig, &expected) {
        return None;
    }
    let payload_raw = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
    let payload = serde_json::from_slice::<serde_json::Value>(&payload_raw).ok()?;
    let exp = payload.get("exp").and_then(|v| v.as_i64())?;
    if exp.saturating_mul(1000) <= now_ms() {
        return None;
    }
    let namespace = payload
        .get("ns")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|ns| !ns.is_empty())?
        .to_string();
    let user_id = match payload.get("uid") {
        Some(serde_json::Value::String(uid)) if !uid.trim().is_empty() => uid.trim().to_string(),
        Some(serde_json::Value::Number(uid)) => uid.to_string(),
        _ => "legacy".to_string(),
    };
    Some(LegacyJwtClaims { user_id, namespace })
}

/// Pure helper for tests: verify a legacy HS256 JWT against raw secret bytes.
pub fn verify_legacy_jwt_with_secret(token: &str, secret: &[u8]) -> bool {
    legacy_jwt_claims_with_secret(token, secret).is_some()
}

fn legacy_jwt_claims(token: &str) -> Option<LegacyJwtClaims> {
    let secret = legacy_jwt_secret()?;
    legacy_jwt_claims_with_secret(token, &secret)
}

pub fn verify_legacy_jwt(token: &str) -> bool {
    legacy_jwt_claims(token).is_some()
}

/// Map verified legacy claims to a scoped non-admin caller.
pub fn legacy_jwt_caller(claims: LegacyJwtClaims) -> Caller {
    Caller::User {
        user_id: claims.user_id,
        namespace: claims.namespace,
        scopes: "user".to_string(),
        token_id: "legacy-jwt".to_string(),
    }
}

/// Resolve a bearer token to a [`Caller`]. Missing / invalid credentials are
/// 401 `unauthorized`.
pub async fn resolve_caller(state: &AppState, token: Option<&str>) -> Result<Caller, ApiError> {
    let token = token.map(str::trim).filter(|t| !t.is_empty());
    let Some(token) = token else {
        return Err(ApiError::unauthorized("invalid or missing bearer token"));
    };

    if token_matches(state.config.client_token.as_deref(), Some(token)) {
        return Ok(Caller::Admin);
    }

    // Legacy old-Web JWT compatibility (optional; migration only): an HS256
    // token signed by the old TS hub's secret is downgraded to a normal user
    // scoped to its `ns` claim — never the static admin owner (2.2-W0-02).
    if token.bytes().filter(|b| *b == b'.').count() == 2
        && let Some(claims) = legacy_jwt_claims(token)
    {
        tracing::warn!(
            namespace = %claims.namespace,
            "legacy HS256 JWT accepted as downgraded user (no admin privileges)"
        );
        return Ok(legacy_jwt_caller(claims));
    }

    let hash = sha256_hex(token);
    if let Ok(guard) = auth_token_cache().lock()
        && let Some((cached, at)) = guard.get(&hash)
        && at.elapsed() < AUTH_CACHE_TTL
    {
        return Ok(cached.clone());
    }
    let row = match state.store.find_valid_token(&hash).await {
        Ok(Some(row)) => row,
        Ok(None) => return Err(ApiError::unauthorized("invalid or missing bearer token")),
        Err(err) => {
            tracing::error!(error = %err, "auth token lookup failed");
            return Err(ApiError::from_store(err));
        }
    };
    if row.subject_kind == "session" {
        // A bot's home chat calling for itself. The session must still exist:
        // one deleted or archived takes its token with it.
        let session = match state.store.get_session(&row.subject_id).await {
            Ok(Some(session)) if session.status == "active" => session,
            Ok(_) => return Err(ApiError::unauthorized("invalid or missing bearer token")),
            Err(err) => {
                tracing::error!(error = %err, "auth session lookup failed");
                return Err(ApiError::from_store(err));
            }
        };
        // The scopes are the token row's own: a bot's token (`bot-tools`) or
        // an ordinary session's (`session-tools`); a row that says neither is
        // a bot's, as every such row was made one.
        let scopes = if row.scopes == SESSION_TOOLS_SCOPES {
            SESSION_TOOLS_SCOPES
        } else if row.scopes == WORKER_TOOLS_SCOPES {
            WORKER_TOOLS_SCOPES
        } else {
            SESSION_TOKEN_SCOPES
        };
        let caller = Caller::User {
            user_id: format!("session:{}", session.id),
            namespace: session.namespace,
            scopes: scopes.to_string(),
            token_id: row.id,
        };
        if let Ok(mut guard) = auth_token_cache().lock() {
            if guard.len() >= AUTH_CACHE_MAX_ENTRIES {
                guard.clear();
            }
            guard.insert(hash, (caller.clone(), std::time::Instant::now()));
        }
        return Ok(caller);
    }
    if row.subject_kind != "user" {
        return Err(ApiError::unauthorized("invalid or missing bearer token"));
    }
    let user = match state.store.get_user(&row.subject_id).await {
        Ok(Some(user)) => user,
        Ok(None) => return Err(ApiError::unauthorized("invalid or missing bearer token")),
        Err(err) => {
            tracing::error!(error = %err, "auth user lookup failed");
            return Err(ApiError::from_store(err));
        }
    };
    let caller = Caller::User {
        user_id: user.id,
        namespace: user.namespace,
        scopes: row.scopes,
        token_id: row.id,
    };
    if let Ok(mut guard) = auth_token_cache().lock() {
        if guard.len() >= AUTH_CACHE_MAX_ENTRIES {
            guard.clear();
        }
        guard.insert(hash, (caller.clone(), std::time::Instant::now()));
    }
    Ok(caller)
}

fn auth_token_cache()
-> &'static std::sync::Mutex<std::collections::HashMap<String, (Caller, std::time::Instant)>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, (Caller, std::time::Instant)>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Clear the short-TTL in-memory token auth cache (called on logout/revoke).
pub fn invalidate_auth_cache() {
    if let Ok(mut guard) = auth_token_cache().lock() {
        guard.clear();
    }
}

const AUTH_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(30);
const AUTH_CACHE_MAX_ENTRIES: usize = 1024;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_jwt_verification_and_expiry() {
        fn b64(v: &serde_json::Value) -> String {
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(v).unwrap())
        }
        let secret = b"legacy-test-secret-32-bytes-long";
        let header = b64(&serde_json::json!({"alg":"HS256","typ":"JWT"}));
        let payload = b64(&serde_json::json!({"uid":1,"ns":"default","exp": (now_ms()/1000)+3600}));
        let signing = format!("{header}.{payload}");
        let sig = URL_SAFE_NO_PAD.encode(hmac_sha256(secret, signing.as_bytes()));
        let token = format!("{signing}.{sig}");
        assert!(verify_legacy_jwt_with_secret(&token, secret));
        assert!(!verify_legacy_jwt_with_secret(&token, b"other"));
        assert!(!verify_legacy_jwt_with_secret("not-a-jwt", secret));
        let expired_payload = b64(&serde_json::json!({"uid":1,"ns":"default","exp": 1}));
        let signing2 = format!("{header}.{expired_payload}");
        let sig2 = URL_SAFE_NO_PAD.encode(hmac_sha256(secret, signing2.as_bytes()));
        assert!(!verify_legacy_jwt_with_secret(
            &format!("{signing2}.{sig2}"),
            secret
        ));
        let claims = legacy_jwt_claims_with_secret(&token, secret).expect("claims");
        assert_eq!(claims.user_id, "1");
        assert_eq!(claims.namespace, "default");
        let caller = legacy_jwt_caller(claims);
        assert!(!caller.is_admin(), "legacy JWT must never be admin");
        assert_eq!(caller.namespace(), Some("default"));
        assert_eq!(caller.scopes(), "user");
        assert_eq!(caller.user_id(), Some("1"));
    }

    #[test]
    fn constant_time_eq_basics() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"ab"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn token_matches_denies_when_unset() {
        assert!(!token_matches(None, Some("x")));
        assert!(!token_matches(Some(""), Some("")));
        assert!(!token_matches(Some("secret"), None));
        assert!(!token_matches(Some("secret"), Some("wrong")));
        assert!(token_matches(Some("secret"), Some("secret")));
    }

    #[test]
    fn password_hash_and_verify_roundtrip() {
        let hash = hash_password("correct horse battery").expect("hash");
        assert_ne!(hash, "correct horse battery");
        assert!(verify_password("correct horse battery", &hash));
        assert!(!verify_password("wrong password", &hash));
        assert!(!verify_password(
            "correct horse battery",
            "not-a-phc-string"
        ));
    }

    #[test]
    fn generated_tokens_are_64_hex_chars_and_unique() {
        let a = generate_token();
        let b = generate_token();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
        let hash = sha256_hex(&a);
        assert_eq!(hash.len(), 64);
        assert_ne!(hash, a);
    }

    #[test]
    fn dummy_verify_is_false_without_hash_and_real_verify_still_works() {
        assert!(!verify_password_with_dummy("pw", None));
        let hash = hash_password("correct horse").expect("hash");
        assert!(verify_password_with_dummy("correct horse", Some(&hash)));
        assert!(!verify_password_with_dummy("wrong", Some(&hash)));
    }

    #[test]
    fn rate_limiter_counts_attempts_and_resets_after_window() {
        let limiter = AuthRateLimiter::new(3, 1_000);
        let t0 = 1_000_000;
        assert!(limiter.check_at("login", "alice", t0).is_ok());
        assert!(limiter.check_at("login", "alice", t0 + 10).is_ok());
        assert!(limiter.check_at("login", "alice", t0 + 20).is_ok());
        let err = limiter
            .check_at("login", "alice", t0 + 30)
            .expect_err("4th attempt in window must be limited");
        assert_eq!(err.status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(err.code, "too_many_requests");
        assert!(err.retry_after.is_some());

        // Different username and different action are unaffected.
        assert!(limiter.check_at("login", "bob", t0 + 40).is_ok());
        assert!(limiter.check_at("register", "alice", t0 + 40).is_ok());

        // Case folding: "Alice" shares alice's bucket even in a new window?
        // (still limited at t0+50, since MySQL usernames are case-insensitive)
        assert!(limiter.check_at("login", "ALICE", t0 + 50).is_err());

        // Once the window elapses the bucket resets.
        assert!(limiter.check_at("login", "alice", t0 + 1_000).is_ok());
        assert!(limiter.check_at("login", "alice", t0 + 1_010).is_ok());
        assert!(limiter.check_at("login", "alice", t0 + 1_020).is_ok());
        assert!(limiter.check_at("login", "alice", t0 + 1_030).is_err());
    }

    #[test]
    fn rate_limiter_zero_config_collapses_to_one_and_never_div_by_zero() {
        let limiter = AuthRateLimiter::new(0, 0);
        assert!(limiter.check_at("login", "x", 10).is_ok());
        assert!(limiter.check_at("login", "x", 10).is_err());
        // next millisecond is a fresh 1ms window
        assert!(limiter.check_at("login", "x", 11).is_ok());
    }
}
