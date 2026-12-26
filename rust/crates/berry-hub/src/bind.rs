//! G-12 device binding: one-time codes redeemed by a new device for a fresh
//! user access token.
//!
//! - `POST /api/v1/bind/codes` (authenticated **user**): generates an 8-char
//!   code from a 32-symbol unambiguous alphabet (~40 bits), stored only as
//!   SHA-256 hex with `expires_at = now + BERRY_BIND_CODE_TTL_MS` (default 5
//!   minutes). Returns the plaintext once plus a `berry://bind?...` URI that
//!   the client may render as a QR code (the hub never renders images).
//! - `POST /api/v1/bind/complete` (unauthenticated): redeems the code once in
//!   a single transaction (marks it used, inserts a new `auth_tokens` row for
//!   the code owner) and returns `{accessToken, expiresAt, user, namespace}`.
//!   Expired → 400 `bind_code_expired`; already used → 409 `bind_code_used`;
//!   unknown/malformed → 404 `bind_code_not_found`.
//! - `GET /api/v1/bind/codes/{code}` (authenticated owner or Admin): status
//!   `"valid" | "used" | "expired"`. Other users' codes appear as 404.

use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use berry_protocol::{
    BindCodeResponse, BindCodeStatusResponse, CompleteBindRequest, CompleteBindResponse,
};
use berry_store::BindRedeemOutcome;
use rand::RngCore;

use crate::auth::{Caller, generate_token, sha256_hex};
use crate::error::ApiError;
use crate::http::{parse_json, require_client};
use crate::state::{AppState, now_ms};

/// Alphabet for bind codes: 32 unambiguous uppercase symbols (no `0/O/1/I`).
const BIND_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/// Length of a bind code.
pub const BIND_CODE_LEN: usize = 8;
/// Attempts to find a collision-free code.
const BIND_CODE_GENERATE_ATTEMPTS: usize = 5;

fn now_ms_utc() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn generate_bind_code() -> String {
    let mut out = String::with_capacity(BIND_CODE_LEN);
    let mut bytes = [0u8; BIND_CODE_LEN];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    for b in bytes {
        out.push(BIND_ALPHABET[(b as usize) % BIND_ALPHABET.len()] as char);
    }
    out
}

fn normalize_code(raw: &str) -> String {
    raw.trim().to_ascii_uppercase()
}

fn valid_code_format(code: &str) -> bool {
    code.len() == BIND_CODE_LEN && code.bytes().all(|b| BIND_ALPHABET.contains(&b))
}

fn percent_encode_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~');
        if unreserved {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn build_bind_uri(state: &AppState, code: &str) -> String {
    match &state.config.public_url {
        Some(url) => format!(
            "berry://bind?hub={}&code={}",
            percent_encode_query(url.trim_end_matches('/')),
            code
        ),
        None => format!("berry://bind?code={code}"),
    }
}

/// `POST /api/v1/bind/codes` → 201 `BindCodeResponse{code, expiresAt, bindUri}`.
///
/// Requires a **user** token (Admin static token has no account to bind →
/// 403 `forbidden`). The code is single-use and expires after
/// `BERRY_BIND_CODE_TTL_MS`.
pub async fn create_bind_code(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<BindCodeResponse>), ApiError> {
    let caller = require_client(&state, &headers).await?;
    let (user_id, namespace) = match &caller {
        Caller::User {
            user_id, namespace, ..
        } => (user_id.clone(), namespace.clone()),
        Caller::Admin => {
            return Err(ApiError::forbidden(
                "forbidden",
                "bind codes must be created by a user account, not the admin token",
            ));
        }
    };
    let ttl_ms = state.config.bind_code_ttl_ms.min(i64::MAX as u64) as i64;
    let expires_at = now_ms().saturating_add(ttl_ms);
    for _ in 0..BIND_CODE_GENERATE_ATTEMPTS {
        let code = generate_bind_code();
        let code_hash = sha256_hex(&code);
        match state
            .store
            .create_bind_code(&code_hash, &namespace, &user_id, expires_at)
            .await
        {
            Ok(_row) => {
                let bind_uri = build_bind_uri(&state, &code);
                return Ok((
                    StatusCode::CREATED,
                    Json(BindCodeResponse {
                        code,
                        expires_at,
                        bind_uri,
                    }),
                ));
            }
            Err(berry_store::StoreError::Conflict(_)) => continue,
            Err(err) => return Err(ApiError::from_store(err)),
        }
    }
    Err(ApiError::internal("failed to allocate a unique bind code"))
}

/// `POST /api/v1/bind/complete` — unauthenticated redemption.
pub async fn complete_bind(
    State(state): State<AppState>,
    body: Result<Json<CompleteBindRequest>, JsonRejection>,
) -> Result<Json<CompleteBindResponse>, ApiError> {
    let req = parse_json(body)?;
    let code = normalize_code(&req.code);
    if !valid_code_format(&code) {
        return Err(ApiError::not_found(
            "bind_code_not_found",
            "bind code not found",
        ));
    }
    let code_hash = sha256_hex(&code);
    // A fresh 32-byte user token; stored hashed by the store transaction.
    let access_token = generate_token();
    let token_hash = sha256_hex(&access_token);
    let ttl_ms = state.config.auth_token_ttl_days.saturating_mul(86_400_000) as i64;
    let now = now_ms_utc();
    let expires_at = now.saturating_add(ttl_ms);
    match state
        .store
        .redeem_bind_code(&code_hash, now, &token_hash, Some(expires_at))
        .await
        .map_err(ApiError::from_store)?
    {
        BindRedeemOutcome::NotFound => Err(ApiError::not_found(
            "bind_code_not_found",
            "bind code not found",
        )),
        BindRedeemOutcome::Used => Err(ApiError::conflict(
            "bind_code_used",
            "bind code has already been used",
        )),
        BindRedeemOutcome::Expired => Err(ApiError::bad_request(
            "bind_code_expired",
            "bind code has expired",
        )),
        BindRedeemOutcome::Redeemed { row, token_id: _ } => {
            let user = state
                .store
                .get_user(&row.user_id)
                .await
                .map_err(ApiError::from_store)?
                .ok_or_else(|| {
                    ApiError::conflict(
                        "bind_user_missing",
                        "the account this bind code belonged to no longer exists",
                    )
                })?;
            // L-01 token hygiene (best effort), same as login.
            if let Err(err) = state.store.delete_expired_tokens(now).await {
                tracing::warn!(error = %err, "failed to delete expired auth tokens");
            }
            let max_tokens = state.config.auth_max_tokens_per_user;
            if max_tokens > 0
                && let Err(err) = state
                    .store
                    .prune_excess_tokens("user", &row.user_id, max_tokens)
                    .await
            {
                tracing::warn!(
                    error = %err,
                    user_id = %row.user_id,
                    "failed to prune excess auth tokens"
                );
            }
            Ok(Json(CompleteBindResponse {
                access_token,
                expires_at: Some(expires_at),
                user: user.to_dto(),
                namespace: row.namespace,
            }))
        }
    }
}

/// `GET /api/v1/bind/codes/{code}` — creator or Admin only.
pub async fn get_bind_code_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(raw_code): Path<String>,
) -> Result<Json<BindCodeStatusResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let code = normalize_code(&raw_code);
    if !valid_code_format(&code) {
        return Err(ApiError::not_found(
            "bind_code_not_found",
            "bind code not found",
        ));
    }
    let code_hash = sha256_hex(&code);
    let row = state
        .store
        .get_bind_code(&code_hash)
        .await
        .map_err(ApiError::from_store)?
        .filter(|row| match &caller {
            Caller::Admin => true,
            Caller::User { user_id, .. } => &row.user_id == user_id,
        })
        .ok_or_else(|| ApiError::not_found("bind_code_not_found", "bind code not found"))?;
    let now = now_ms();
    let status = if row.used_at.is_some() {
        "used"
    } else if row.expires_at <= now {
        "expired"
    } else {
        "valid"
    };
    Ok(Json(BindCodeStatusResponse {
        status: status.to_string(),
        expires_at: row.expires_at,
        used_at: row.used_at,
    }))
}
