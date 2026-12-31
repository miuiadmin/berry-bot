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

async fn agent_profile_route(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let flavor =
        berry_protocol::session_agent_flavor(session.agent.as_deref(), session.metadata.as_ref());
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
    // Steering is offered only when the runner's adapter for this flavor
    // actually implements it (truthful capability, G2/G6); the registry
    // metadata gate is applied inside `agent_profile`.
    let runtime_steer = if active {
        let machine_id = session
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|machine_id| !machine_id.is_empty());
        match machine_id {
            Some(machine_id) => state
                .runners
                .read()
                .await
                .get(machine_id)
                .is_some_and(|handle| handle.can_steer_for(Some(&flavor))),
            None => false,
        }
    } else {
        false
    };
    let turn_active = active
        && active_turn(&state, &id)
            .await
            .is_some_and(|turn| turn.started);
    let profile = agent_profile(
        spec,
        &id,
        active,
        turn_active,
        session.metadata.as_ref(),
        runtime_steer,
    );
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(profile),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    #[test]
    fn flavor_rule_is_the_shared_protocol_helper() {
        use berry_protocol::session_agent_flavor;
        assert_eq!(session_agent_flavor(Some("codex"), None), "codex");
        assert_eq!(
            session_agent_flavor(None, Some(&serde_json::json!({"flavor": "dsh"}))),
            "dsh"
        );
        assert_eq!(session_agent_flavor(None, None), "claude");
        assert_eq!(session_agent_flavor(Some("  "), None), "claude");
    }
}
