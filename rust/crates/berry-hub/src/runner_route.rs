//! Active-generation runner resolution for new traffic (`P12`,
//! `2.2-W2-08`).
//!
//! Control frames for an in-flight turn (`approve`/`answer`/`cancel`/`steer`/
//! `plan_response`) use [`crate::http::runner_for_session`], which follows
//! the turn's owning connection and can land on a draining generation. New
//! traffic — a new prompt, a new PTY, a new session RPC — must only ever be
//! routed to the machine's current active generation. Keeping this lookup in
//! its own module keeps `http.rs` within the A3 monolith cap.

use std::time::Duration;

use berry_store::SessionRow;
use tokio::sync::mpsc;

use crate::error::ApiError;
use crate::state::{AppState, RunnerHandle};

/// Resolve the machine's active-generation runner for `session`, applying
/// the same machine/namespace/agent validation as
/// [`crate::http::runner_for_session`] but never using the in-flight turn
/// affinity shortcut.
pub(crate) async fn active_runner_for_session(
    state: &AppState,
    session: &SessionRow,
) -> Result<(String, RunnerHandle), ApiError> {
    let machine_id = session
        .machine_id
        .clone()
        .filter(|m| !m.trim().is_empty())
        .ok_or_else(|| {
            ApiError::conflict("runner_unavailable", "session has no machine assigned")
        })?;
    let mut handle = None;
    for _ in 0..25 {
        {
            let guard = state.runners.read().await;
            handle = guard.get(&machine_id).cloned();
        }
        if handle.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let Some(handle) = handle else {
        return Err(ApiError::conflict(
            "runner_unavailable",
            format!("no online runner for machine {machine_id}"),
        ));
    };
    if handle.namespace != session.namespace {
        tracing::warn!(
            session_id = %session.id,
            machine_id = %machine_id,
            session_namespace = %session.namespace,
            runner_namespace = %handle.namespace,
            "runner namespace does not match session namespace; refusing to route"
        );
        return Err(ApiError::conflict(
            "runner_unavailable",
            format!("no online runner for machine {machine_id}"),
        ));
    }
    if !handle.supports_agent(session.agent.as_deref()) {
        return Err(ApiError::conflict(
            "agent_unsupported",
            format!(
                "the runner on machine {machine_id} does not offer agent {}",
                session.agent.as_deref().unwrap_or_default()
            ),
        ));
    }
    Ok((machine_id, handle))
}

/// Find the sender for the online runner that owns `session.machine_id`
/// (validated for machine ownership + namespace match, see
/// [`crate::http::runner_for_session`]).
pub(crate) async fn runner_sender_for_session(
    state: &AppState,
    session: &SessionRow,
) -> Result<mpsc::Sender<String>, ApiError> {
    crate::http::runner_for_session(state, session)
        .await
        .map(|(_, handle)| handle.tx)
}

/// Whether `machine_id` has a runner that can take a control frame for the
/// session: its active generation, or the live connection that still owns
/// the session's in-flight turn (for example a draining generation after a
/// cutover while the new active is briefly disconnected).
pub(crate) async fn session_has_online_runner(
    state: &AppState,
    session_id: &str,
    machine_id: &str,
) -> bool {
    if state.runners.read().await.contains_key(machine_id) {
        return true;
    }
    let owner = state
        .active_turns
        .read()
        .await
        .get(session_id)
        .and_then(|turn| turn.conn_id);
    match owner {
        Some(conn_id) => state.runner_by_conn_id(conn_id).await.is_some(),
        None => false,
    }
}
