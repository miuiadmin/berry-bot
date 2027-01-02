//! Multi-user authentication HTTP endpoints (`register`, `login`, `me`,
//! `logout`, `logout-all`) extracted from `http.rs` under Berry 2.0 Wave 2/3.

use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::{HeaderMap, StatusCode};
use axum::{Json, Router};
use berry_protocol::{LoginRequest, LoginResponse, MeResponse, RegisterRequest, RegisterResponse};
use berry_store::{FirstUserOutcome, StoreError};
use serde_json::{Value, json};

use crate::auth::{
    Caller, bearer_from_headers, generate_token, hash_password, refuse_tool_tokens, sha256_hex,
    token_matches, verify_password_with_dummy,
};
use crate::error::ApiError;
use crate::http::{is_valid_namespace, parse_json, require_client};
use crate::state::{AppState, now_ms};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/auth/register", axum::routing::post(register))
        .route("/api/v1/auth/login", axum::routing::post(login))
        .route("/api/v1/auth/me", axum::routing::get(me))
        .route("/api/v1/auth/logout", axum::routing::post(logout))
        .route("/api/v1/auth/logout-all", axum::routing::post(logout_all))
        .route(
            "/api/v1/auth/stream-ticket",
            axum::routing::post(mint_stream_ticket),
        )
        .route(
            "/api/v1/runner/auth/enroll",
            axum::routing::post(runner_auth_enroll),
        )
        .route(
            "/api/v1/runtime/auth/enroll",
            axum::routing::post(runner_auth_enroll),
        )
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamTicketRequest {
    path: String,
    #[serde(default)]
    session_id: Option<String>,
}

/// `POST /api/v1/auth/stream-ticket` (Berry 2.1 `2.1-W0-03` / A-07) — mints a
/// 30s single-use ticket bound to `(caller, path, sessionId?)` so WebSocket
/// and SSE handshakes never need long-lived bearer tokens in URL query strings.
/// Header Bearer auth only; refuses all agent tool tokens.
async fn mint_stream_ticket(
    State(state): State<AppState>,
    crate::extract::HumanCaller(caller): crate::extract::HumanCaller,
    body: Result<Json<StreamTicketRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let req = parse_json(body)?;
    let raw_path = req.path.trim();
    let (canonical_path, session_id) = match raw_path {
        "/ws/v1/client" => ("/ws/v1/client".to_string(), None),
        "/ws/v1/terminal" => ("/ws/v1/terminal".to_string(), None),
        "/api/v1/sessions/events/stream" => {
            let sid = req
                .session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    ApiError::bad_request(
                        "invalid_request",
                        "sessionId is required for SSE stream tickets",
                    )
                })?
                .to_string();
            ("/api/v1/sessions/events/stream".to_string(), Some(sid))
        }
        other => {
            if let Some(rest) = other.strip_prefix("/api/v1/sessions/")
                && let Some(sid) = rest.strip_suffix("/events/stream")
                && !sid.is_empty()
                && !sid.contains('/')
            {
                (
                    "/api/v1/sessions/events/stream".to_string(),
                    Some(sid.to_string()),
                )
            } else {
                return Err(ApiError::bad_request(
                    "invalid_stream_path",
                    "path must be /ws/v1/client, /ws/v1/terminal, or /api/v1/sessions/{id}/events/stream",
                ));
            }
        }
    };
    let (ticket, expires_at) =
        state.mint_stream_ticket(caller, canonical_path.clone(), session_id.clone());
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "ticket": ticket,
            "expiresAt": expires_at,
            "ttlSeconds": crate::state::STREAM_TICKET_TTL_MS / 1000,
            "path": canonical_path,
            "sessionId": session_id,
        })),
    ))
}

/// `POST /api/v1/auth/logout-all` (L-01 / P1 A-07) — revokes every active user
/// token for the calling user AND every active `session-tools`/`bot-tools` token
/// in the caller's namespace; static admin tokens return 200 `{revoked: 0}`.
async fn logout_all(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    let (user_revoked, session_revoked, relay_revoked) = match (&caller, caller.user_id()) {
        (Caller::User { namespace, .. }, Some(uid)) => {
            let u = state
                .store
                .revoke_all_user_tokens(uid)
                .await
                .map_err(ApiError::from_store)?;
            let s = state
                .store
                .revoke_namespace_session_tokens(namespace)
                .await
                .map_err(ApiError::from_store)?;
            let r = state.model_catalog.revoke_namespace(namespace).await;
            crate::auth::invalidate_auth_cache();
            (u, s, r)
        }
        _ => (0, 0, 0),
    };
    Ok((
        StatusCode::OK,
        Json(json!({
            "revoked": user_revoked + session_revoked + relay_revoked,
            "userTokens": user_revoked,
            "sessionTokens": session_revoked,
            "relayTokens": relay_revoked,
        })),
    ))
}

// ---------------------------------------------------------------------------
// Auth (multi-user: register / login / me / logout)
// ---------------------------------------------------------------------------

/// `POST /api/v1/auth/register` -> 201 `{user: UserDto}`.
///
/// Two paths:
/// - **Admin token** (`BERRY_CLIENT_TOKEN` / `BERRY_HUB_TOKEN`): may register
///   a user in any namespace matching `[A-Za-z0-9_.-]{1,64}` (default
///   `"default"`); invalid namespace -> 400 `invalid_namespace`.
/// - **Anonymous** (no/invalid token): allowed only while no users exist; the
///   very first user is pinned to namespace `"default"` (a different
///   requested namespace -> 400 `invalid_namespace`). The check-then-insert is
///   serialized by a MySQL named lock (`create_first_user_if_none`), so
///   concurrent anonymous requests yield exactly one 201 and the rest 403
///   `forbidden`. Once any user exists anonymous registration is always 403.
///
/// Duplicate username -> 409 `username_taken`.
async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<RegisterRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<RegisterResponse>), ApiError> {
    let token = bearer_from_headers(&headers);
    let is_admin = token_matches(state.config.client_token.as_deref(), token.as_deref());
    let req = parse_json(body)?;
    let username = req.username.trim().to_string();
    state.auth_rate_limit.check("register", &username)?;
    if username.is_empty() || username.chars().count() > 191 {
        return Err(ApiError::bad_request(
            "invalid_username",
            "username must be 1-191 characters",
        ));
    }
    let password = req.password;
    let password_len = password.chars().count();
    if !(8..=256).contains(&password_len) {
        return Err(ApiError::bad_request(
            "invalid_password",
            "password must be 8-256 characters",
        ));
    }
    let requested_namespace = req
        .namespace
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if is_admin {
        let namespace = requested_namespace.unwrap_or("default").to_string();
        if !is_valid_namespace(&namespace) {
            return Err(ApiError::bad_request(
                "invalid_namespace",
                "namespace must match [A-Za-z0-9_.-]{1,64}",
            ));
        }
        let password_hash = hash_password(&password).map_err(|err| {
            tracing::error!(error = %err, "password hashing failed");
            ApiError::internal("failed to hash password")
        })?;
        let user = match state
            .store
            .create_user(&namespace, &username, &password_hash)
            .await
        {
            Ok(user) => user,
            Err(StoreError::Conflict(_)) => {
                return Err(ApiError::conflict(
                    "username_taken",
                    format!("username {username} is already taken"),
                ));
            }
            Err(err) => return Err(ApiError::from_store(err)),
        };
        return Ok((
            StatusCode::CREATED,
            Json(RegisterResponse {
                user: user.to_dto(),
            }),
        ));
    }

    // Anonymous path: fast-path 403 once users exist (avoids Argon2 work for
    // the flood of anonymous registers).
    let user_count = state
        .store
        .count_users()
        .await
        .map_err(ApiError::from_store)?;
    if user_count > 0 {
        if !crate::bootstrap::registration_enabled(&state).await {
            return Err(ApiError::forbidden(
                "forbidden",
                "registration is disabled on this hub",
            ));
        }
        return Err(ApiError::forbidden(
            "forbidden",
            "registration requires an admin token once users exist",
        ));
    }
    if let Some(namespace) = requested_namespace
        && namespace != "default"
    {
        return Err(ApiError::bad_request(
            "invalid_namespace",
            "the first user must be created in the default namespace",
        ));
    }
    let password_hash = hash_password(&password).map_err(|err| {
        tracing::error!(error = %err, "password hashing failed");
        ApiError::internal("failed to hash password")
    })?;
    match state
        .store
        .create_first_user_if_none("default", &username, &password_hash)
        .await
    {
        Ok(FirstUserOutcome::Created(user)) => Ok((
            StatusCode::CREATED,
            Json(RegisterResponse {
                user: user.to_dto(),
            }),
        )),
        Ok(FirstUserOutcome::AlreadyExists) => Err(ApiError::forbidden(
            "forbidden",
            "registration requires an admin token once users exist",
        )),
        Err(StoreError::Conflict(_)) => Err(ApiError::conflict(
            "username_taken",
            format!("username {username} is already taken"),
        )),
        Err(err) => Err(ApiError::from_store(err)),
    }
}

/// `POST /api/v1/auth/login` -> 200 `{accessToken, expiresAt?, user}`.
/// Unknown user and wrong password are indistinguishable: 401
/// `invalid_credentials` (unknown users still run a dummy Argon2 verify so
/// timing does not reveal existence). Attempts are rate limited per
/// action+username (20/5min by default, configurable via
/// `BERRY_AUTH_RATE_LIMIT_MAX` / `BERRY_AUTH_RATE_LIMIT_WINDOW_MS`); over the
/// limit returns 429 `too_many_requests` + `Retry-After`. Issues a user token
/// stored as sha256 hex in `auth_tokens` with `subject_kind = "user"`,
/// `scopes = "client"`.
async fn login(
    State(state): State<AppState>,
    body: Result<Json<LoginRequest>, JsonRejection>,
) -> Result<Json<LoginResponse>, ApiError> {
    let req = parse_json(body)?;
    let username = req.username.trim();
    state.auth_rate_limit.check("login", username)?;
    let invalid = || {
        ApiError::new(
            StatusCode::UNAUTHORIZED,
            "invalid_credentials",
            "invalid username or password",
        )
    };
    if username.is_empty() {
        return Err(invalid());
    }
    let found = state
        .store
        .get_user_by_username(username)
        .await
        .map_err(ApiError::from_store)?;
    let Some(found) = found else {
        let _ = verify_password_with_dummy(&req.password, None);
        return Err(invalid());
    };
    if !verify_password_with_dummy(&req.password, found.password_hash.as_deref()) {
        return Err(invalid());
    }

    let access_token = generate_token();
    let token_hash = sha256_hex(&access_token);
    let ttl_ms = state.config.auth_token_ttl_days.saturating_mul(86_400_000) as i64;
    let now = now_ms();
    let expires_at = Some(now.saturating_add(ttl_ms));
    state
        .store
        .create_auth_token(
            "user",
            &found.id,
            Some(&found.namespace),
            &token_hash,
            "client",
            expires_at,
        )
        .await
        .map_err(ApiError::from_store)?;

    // L-01 token hygiene (best effort): drop expired token rows and cap the
    // number of tokens kept per user (newest kept, oldest deleted).
    if let Err(err) = state.store.delete_expired_tokens(now).await {
        tracing::warn!(error = %err, "failed to delete expired auth tokens");
    }
    let max_tokens = state.config.auth_max_tokens_per_user;
    if max_tokens > 0
        && let Err(err) = state
            .store
            .prune_excess_tokens("user", &found.id, max_tokens)
            .await
    {
        tracing::warn!(error = %err, user_id = %found.id, "failed to prune excess auth tokens");
    }

    Ok(Json(LoginResponse {
        access_token,
        expires_at,
        user: found.without_hash().to_dto(),
    }))
}

/// `GET /api/v1/auth/me`: static admin -> `{user: null, scopes: "admin"}`;
/// user token -> `{user, scopes: "client", namespace}`.
async fn me(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<MeResponse>, ApiError> {
    let caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    match caller {
        Caller::Admin => Ok(Json(MeResponse {
            user: None,
            scopes: "admin".to_string(),
            namespace: None,
        })),
        Caller::User {
            user_id,
            namespace,
            scopes,
            ..
        } => {
            let user = state
                .store
                .get_user(&user_id)
                .await
                .map_err(ApiError::from_store)?
                .ok_or_else(|| ApiError::unauthorized("invalid or missing bearer token"))?;
            Ok(Json(MeResponse {
                user: Some(user.to_dto()),
                scopes,
                namespace: Some(namespace),
            }))
        }
    }
}

/// `POST /api/v1/auth/logout` -> 204. Revokes the presented user token;
/// static admin tokens are stateless config values, so logout is a no-op 204.
async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<StatusCode, ApiError> {
    let caller = refuse_tool_tokens(require_client(&state, &headers).await?)?;
    if let Caller::User { token_id, .. } = caller {
        state
            .store
            .revoke_token(&token_id)
            .await
            .map_err(ApiError::from_store)?;
        crate::auth::invalidate_auth_cache();
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunnerEnrollRequest {
    machine_id: String,
    #[serde(default)]
    namespace: Option<String>,
}

/// `POST /api/v1/runner/auth/enroll` (`2.2-W0-02`): exchange the legacy
/// shared runner token (or a static admin token) for a per-machine credential
/// bound to `(machine_id, namespace)`. Plaintext is returned once; only its
/// SHA-256 hash is stored. Existing credentials of that machine are revoked.
async fn runner_auth_enroll(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Result<Json<RunnerEnrollRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let provided = bearer_from_headers(&headers);
    let authorized = token_matches(state.config.runner_token.as_deref(), provided.as_deref())
        || token_matches(state.config.client_token.as_deref(), provided.as_deref());
    if !authorized {
        return Err(ApiError::unauthorized(
            "invalid or missing runner enrollment token",
        ));
    }
    let req = parse_json(body)?;
    let machine_id = req.machine_id.trim();
    if machine_id.is_empty()
        || machine_id.len() > 128
        || !machine_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-' | ':'))
    {
        return Err(ApiError::bad_request(
            "invalid_machine_id",
            "machineId must be 1..=128 chars of [A-Za-z0-9_.:-]",
        ));
    }
    let machine = state
        .store
        .get_machine(machine_id)
        .await
        .map_err(ApiError::from_store)?;
    let namespace = match (machine.as_ref(), req.namespace.as_deref()) {
        (Some(row), _) => row.namespace.clone(),
        (None, Some(requested)) if is_valid_namespace(requested) => requested.to_string(),
        (None, Some(_)) => {
            return Err(ApiError::bad_request(
                "invalid_namespace",
                "namespace must be 1..=64 chars of [A-Za-z0-9_.-]",
            ));
        }
        (None, None) => "default".to_string(),
    };
    let revoked = state
        .store
        .revoke_machine_tokens(machine_id)
        .await
        .map_err(ApiError::from_store)?;
    let token = format!("brm_{}", generate_token());
    let hash = sha256_hex(&token);
    let row = state
        .store
        .create_machine_token(&namespace, machine_id, &hash)
        .await
        .map_err(ApiError::from_store)?;
    tracing::info!(
        machine_id = %machine_id,
        namespace = %namespace,
        revoked,
        token_id = %row.id,
        "issued per-machine runner credential"
    );
    Ok((
        StatusCode::CREATED,
        Json(json!({
            "ok": true,
            "token": token,
            "tokenId": row.id,
            "machineId": row.machine_id,
            "namespace": row.namespace,
        })),
    ))
}
