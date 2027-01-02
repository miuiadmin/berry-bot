//! Default-deny Axum extractor types (`2.2-W0-02`, L-08).
//!
//! Authentication boundaries are expressed as independent typed extractors
//! instead of ad-hoc `require_*` calls inside handlers:
//! - [`HumanCaller`]: human/admin client; every agent tool token is refused.
//! - [`BotToolCaller`]: Bot Home allowlist (human or `bot-tools`); refuses
//!   `session-tools` and `worker-tools`.
//! - [`SessionToolCaller`]: a session's own token, carrying its session id.
//! - [`RunnerCaller`]: runner WebSocket token (`BERRY_RUNNER_TOKEN`, header
//!   Bearer or policy-gated query token).

use axum::extract::{FromRequestParts, Query};
use axum::http::request::Parts;
use std::collections::HashMap;

use crate::auth::{
    Caller, bearer_from_headers, refuse_non_bot_tools, refuse_tool_tokens, sha256_hex,
    token_matches,
};
use crate::config::RunnerAuthMode;
use crate::error::ApiError;
use crate::http::{require_bot_or_human, require_client};
use crate::state::AppState;

/// A human/admin client (never a tool token).
#[derive(Debug, Clone)]
pub struct HumanCaller(pub Caller);

/// A human or a Bot Home `bot-tools` caller (never session/worker tools).
#[derive(Debug, Clone)]
pub struct BotToolCaller(pub Caller);

/// A session calling with its own token.
#[derive(Debug, Clone)]
pub struct SessionToolCaller {
    pub caller: Caller,
    pub session_id: String,
}

/// An authenticated runner connection.
#[derive(Debug, Clone, Copy)]
pub struct RunnerCaller;

/// Pure gate used by [`HumanCaller`] (also unit-tested without AppState).
pub fn human_caller(caller: Caller) -> Result<Caller, ApiError> {
    refuse_tool_tokens(caller)
}

/// Pure gate used by [`BotToolCaller`].
pub fn bot_tool_caller(caller: Caller) -> Result<Caller, ApiError> {
    refuse_non_bot_tools(caller)
}

/// Pure gate used by [`SessionToolCaller`].
pub fn session_tool_caller(caller: Caller) -> Result<(Caller, String), ApiError> {
    let Some(session_id) = caller.session_id().map(str::to_string) else {
        return Err(ApiError::forbidden(
            "session_tools_only",
            "this route is for a session's own token",
        ));
    };
    Ok((caller, session_id))
}

/// Pure runner-token gate used by [`RunnerCaller`].
pub fn runner_token_gate(configured: Option<&str>, provided: Option<&str>) -> Result<(), ApiError> {
    if token_matches(configured, provided) {
        Ok(())
    } else {
        Err(ApiError::unauthorized("invalid or missing runner token"))
    }
}

impl FromRequestParts<AppState> for HumanCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let caller = require_client(state, &parts.headers).await?;
        human_caller(caller).map(HumanCaller)
    }
}

impl FromRequestParts<AppState> for BotToolCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let caller = require_bot_or_human(state, &parts.headers).await?;
        bot_tool_caller(caller).map(BotToolCaller)
    }
}

impl FromRequestParts<AppState> for SessionToolCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let caller =
            crate::auth::resolve_caller(state, bearer_from_headers(&parts.headers).as_deref())
                .await?;
        let (caller, session_id) = session_tool_caller(caller)?;
        Ok(Self { caller, session_id })
    }
}

impl FromRequestParts<AppState> for RunnerCaller {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let query = match Query::<HashMap<String, String>>::from_request_parts(parts, state).await {
            Ok(Query(query)) => query,
            Err(_) => HashMap::new(),
        };
        let header_token = bearer_from_headers(&parts.headers);
        let query_token = query
            .get("token")
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if header_token.is_none()
            && query_token.is_some()
            && let Err(err) = crate::http_guard::enforce_query_token("runner-ws")
        {
            return Err(err);
        }
        let token = header_token.or(query_token);
        let mode = state.config.runner_auth_mode;
        if mode == RunnerAuthMode::Dual
            && runner_token_gate(state.config.runner_token.as_deref(), token.as_deref()).is_ok()
        {
            return Ok(RunnerCaller);
        }
        // Per-machine credential: token hash must match `(machine_id,
        // namespace)` and the request must name the same machine in the
        // `X-Berry-Machine-Id` header.
        let machine_id = parts
            .headers
            .get("x-berry-machine-id")
            .and_then(|value| value.to_str().ok())
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if let (Some(token), Some(machine_id)) = (token.as_deref(), machine_id) {
            let hash = sha256_hex(token);
            match state.store.find_valid_machine_token(&hash).await {
                Ok(Some(row)) if row.machine_id == machine_id => return Ok(RunnerCaller),
                Ok(_) => {}
                Err(err) => {
                    tracing::error!(error = %err, "per-machine runner token lookup failed");
                    return Err(ApiError::from_store(err));
                }
            }
        }
        Err(ApiError::unauthorized(
            "invalid or missing runner credentials",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn user(scopes: &str) -> Caller {
        Caller::User {
            user_id: "user-1".to_string(),
            namespace: "default".to_string(),
            scopes: scopes.to_string(),
            token_id: "tok-1".to_string(),
        }
    }

    fn session(scopes: &str) -> Caller {
        Caller::User {
            user_id: "session:s1".to_string(),
            namespace: "default".to_string(),
            scopes: scopes.to_string(),
            token_id: "tok-s".to_string(),
        }
    }

    #[test]
    fn human_extractor_refuses_all_tool_tokens() {
        assert!(human_caller(Caller::Admin).is_ok());
        assert!(human_caller(user("user")).is_ok());
        for scopes in ["session-tools", "bot-tools", "worker-tools"] {
            let err = human_caller(user(scopes)).unwrap_err();
            assert_eq!(err.status, axum::http::StatusCode::FORBIDDEN);
            assert_eq!(err.code, "tool_token_forbidden");
        }
    }

    #[test]
    fn bot_extractor_allows_human_and_bot_but_refuses_session_and_worker() {
        assert!(bot_tool_caller(Caller::Admin).is_ok());
        assert!(bot_tool_caller(user("user")).is_ok());
        assert!(bot_tool_caller(session("bot-tools")).is_ok());
        for scopes in ["session-tools", "worker-tools"] {
            let err = bot_tool_caller(user(scopes)).unwrap_err();
            assert_eq!(err.status, axum::http::StatusCode::FORBIDDEN);
            assert_eq!(err.code, "session_tools_only");
        }
    }

    #[test]
    fn session_extractor_requires_a_session_token_and_carries_its_id() {
        let (_, id) = session_tool_caller(session("session-tools")).unwrap();
        assert_eq!(id, "s1");
        let (_, id) = session_tool_caller(session("bot-tools")).unwrap();
        assert_eq!(id, "s1");
        let err = session_tool_caller(user("user")).unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::FORBIDDEN);
        assert_eq!(err.code, "session_tools_only");
        let err = session_tool_caller(Caller::Admin).unwrap_err();
        assert_eq!(err.code, "session_tools_only");
    }

    #[test]
    fn runner_gate_default_denies_missing_or_wrong_tokens() {
        assert!(runner_token_gate(Some("runner-secret"), Some("runner-secret")).is_ok());
        let err = runner_token_gate(Some("runner-secret"), Some("wrong")).unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::UNAUTHORIZED);
        let err = runner_token_gate(None, Some("anything")).unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::UNAUTHORIZED);
        let err = runner_token_gate(Some("runner-secret"), None).unwrap_err();
        assert_eq!(err.status, axum::http::StatusCode::UNAUTHORIZED);
    }
}
