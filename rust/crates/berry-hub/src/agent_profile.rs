//! Agent capability profile (`Berry 2.1` `2.1-W1-06` / `PR-P2`):
//! `GET /api/v1/sessions/{id}/agent-profile`.
//!
//! Derived, never stored (G1): the flavor registry in `berry_protocol::flavors`
//! ∩ the session's facts (agent flavor, metadata steering gates, runner
//! availability, active turn). The shape is the legacy hub's
//! `AgentProfile { contract, flavor, capabilities, sessionId }`
//! (`agentDirectory.ts` `createAgentProfileRoutes`); an unknown flavor is
//! `400 unsupported_flavor`, as it was there.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use berry_protocol::{agent_profile, flavor_spec};

use crate::availability::MachineDirectory;
use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, require_client};
use crate::queue::active_turn;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/api/v1/sessions/{id}/agent-profile",
        get(agent_profile_route),
    )
}

/// The session's flavor: its `agent` column, else `metadata.flavor`, else
/// Claude (the legacy default).
fn session_flavor(session: &berry_store::SessionRow) -> String {
    session
        .agent
        .as_deref()
        .map(str::trim)
        .filter(|flavor| !flavor.is_empty())
        .map(str::to_string)
        .or_else(|| {
            session
                .metadata
                .as_ref()
                .and_then(|meta| meta.get("flavor"))
                .and_then(|value| value.as_str())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "claude".to_string())
}

async fn agent_profile_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let flavor = session_flavor(&session);
    let Some(spec) = flavor_spec(&flavor) else {
        return Err(ApiError::bad_request(
            "unsupported_flavor",
            format!("unsupported agent flavor {flavor}"),
        ));
    };
    // `active`: the session's runner can run it right now (online, offers the
    // agent, not archived). `remote`: the hub controls the session (always
    // true for Rust-hub sessions; the legacy `controlledByUser` cases are gone).
    let active = MachineDirectory::snapshot(&state)
        .await
        .availability(&session)
        .is_ready();
    let turn_active = active
        && active_turn(&state, &id)
            .await
            .is_some_and(|turn| turn.started);
    let profile = agent_profile(spec, &id, active, turn_active, session.metadata.as_ref());
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(profile),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(
        agent: Option<&str>,
        metadata: Option<serde_json::Value>,
    ) -> berry_store::SessionRow {
        berry_store::SessionRow {
            id: "s1".into(),
            namespace: "default".into(),
            machine_id: None,
            tag: None,
            agent: agent.map(str::to_string),
            model: None,
            cwd: None,
            status: "active".into(),
            title: None,
            title_locked: false,
            pinned: false,
            pinned_at: None,
            permission_mode: None,
            interaction_mode: None,
            global_pinned: false,
            reasoning_effort: None,
            native_session_id: None,
            native_session_agent: None,
            metadata,
            epoch: 0,
            last_seq: 0,
            transcript_seq: 0,
            last_event_at: None,
            last_user_message_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn flavor_falls_back_to_metadata_then_claude() {
        assert_eq!(session_flavor(&session(Some("codex"), None)), "codex");
        assert_eq!(
            session_flavor(&session(None, Some(serde_json::json!({"flavor": "dsh"})))),
            "dsh"
        );
        assert_eq!(session_flavor(&session(None, None)), "claude");
        assert_eq!(session_flavor(&session(Some("  "), None)), "claude");
    }
}
