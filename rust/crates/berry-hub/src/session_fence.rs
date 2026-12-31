//! Unified write fence for destructive conversation history operations
//! (Berry 2.1 `2.1-W2-03` / `RC-M2`): session delete, rewind, clear, message
//! delete/truncate, and fork's read of its source.
//!
//! Every such route goes through one gate — `AppState::queue_gate`, the same
//! lock prompt dispatch holds — and optionally an optimistic
//! `(expectedEpoch, expectedLastSeq)` expectation, checked against the
//! session row reloaded *under* the gate. A mismatch is 409 `session_changed`
//! with the authoritative `{epoch, lastSeq}` in both the error object and the
//! top level, so a client can refresh and retry.
//!
//! After a history mutation the fence settles what the old history left
//! behind: the session checkpoint cache, pending runner-upgrade resume
//! prompts, the native agent session id (the next turn starts a fresh native
//! session seeded from what remains), active `session_tasks` (paused so an
//! old schedule cannot replay deleted history), and stale turn bookkeeping.
//! Active turns are refused (`409 turn_active`) while the fence is held;
//! callers that have their own stop-then-delete semantics (session delete)
//! do that before the mutation.

use std::collections::HashMap;

use berry_store::{STATE_ACTIVE, STATE_PAUSED, SessionRow};

use crate::error::ApiError;
use crate::state::{AppState, now_ms};

/// `(expectedEpoch, expectedLastSeq)` a caller observed for a session.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct FenceExpectation {
    pub epoch: Option<i64>,
    pub last_seq: Option<i64>,
}

impl FenceExpectation {
    pub fn from_parts(epoch: Option<i64>, last_seq: Option<i64>) -> Result<Self, ApiError> {
        if epoch.is_some_and(|v| v < 0) {
            return Err(ApiError::bad_request(
                "invalid_request",
                "expectedEpoch must be >= 0",
            ));
        }
        if last_seq.is_some_and(|v| v < 0) {
            return Err(ApiError::bad_request(
                "invalid_request",
                "expectedLastSeq must be >= 0",
            ));
        }
        Ok(Self { epoch, last_seq })
    }

    /// Read `?expectedEpoch=&expectedLastSeq=` for DELETE/query-only routes.
    pub fn from_query(query: &HashMap<String, String>) -> Result<Self, ApiError> {
        fn one(query: &HashMap<String, String>, name: &str) -> Result<Option<i64>, ApiError> {
            match query.get(name).map(|v| v.trim()) {
                None | Some("") => Ok(None),
                Some(raw) => raw.parse::<i64>().map(Some).map_err(|_| {
                    ApiError::bad_request("invalid_request", format!("{name} must be an integer"))
                }),
            }
        }
        Self::from_parts(one(query, "expectedEpoch")?, one(query, "expectedLastSeq")?)
    }

    pub fn is_empty(&self) -> bool {
        self.epoch.is_none() && self.last_seq.is_none()
    }

    /// Check the expectation against the authoritative session row.
    pub fn check(&self, session: &SessionRow) -> Result<(), ApiError> {
        if self.is_empty() {
            return Ok(());
        }
        if self.epoch.is_some_and(|e| e != session.epoch)
            || self.last_seq.is_some_and(|s| s != session.last_seq)
        {
            return Err(ApiError::conflict(
                "session_changed",
                format!(
                    "session {} changed (epoch {}, lastSeq {}); refresh and retry",
                    session.id, session.epoch, session.last_seq
                ),
            )
            .with_details(serde_json::json!({
                "sessionId": session.id,
                "epoch": session.epoch,
                "lastSeq": session.last_seq,
            })));
        }
        Ok(())
    }
}

/// Held while a history mutation runs. Dropping it releases `queue_gate`.
pub(crate) struct SessionFence {
    _gate: tokio::sync::OwnedMutexGuard<()>,
}

impl SessionFence {
    pub async fn enter(
        state: &AppState,
        session_id: &str,
        expected: FenceExpectation,
    ) -> Result<(Self, SessionRow), ApiError> {
        let gate = state.queue_gate.clone().lock_owned().await;
        let session = state
            .store
            .get_session(session_id)
            .await
            .map_err(ApiError::from_store)?
            .ok_or_else(|| {
                ApiError::not_found(
                    "session_not_found",
                    format!("session {session_id} not found"),
                )
            })?;
        expected.check(&session)?;
        Ok((Self { _gate: gate }, session))
    }

    /// Refuse a history mutation while a turn is active or prompts are queued.
    pub async fn require_idle(state: &AppState, session_id: &str) -> Result<(), ApiError> {
        if crate::queue::active_turn(state, session_id).await.is_some() {
            return Err(ApiError::conflict(
                "turn_active",
                format!("session {session_id} has an active turn; cancel it first"),
            ));
        }
        Ok(())
    }
}

/// Settle what an old conversation history left behind after a destructive
/// mutation (rewind / clear / message delete or truncate): checkpoints,
/// pending runner resume prompts, the native session id, active scheduled
/// tasks and stale-turn bookkeeping. Runs under the fence.
pub(crate) async fn settle_history(state: &AppState, session_id: &str) -> Result<(), ApiError> {
    state
        .store
        .clear_history_side_state(session_id)
        .await
        .map_err(ApiError::from_store)?;
    state
        .store
        .clear_native_session(session_id)
        .await
        .map_err(ApiError::from_store)?;
    pause_active_tasks(state, session_id).await?;
    state.stale_turns.write().await.remove(session_id);
    Ok(())
}

/// Pause every active `session_tasks` row of a session (`paused` tasks stay
/// paused). The history mutation made their pending schedule stale.
pub(crate) async fn pause_active_tasks(state: &AppState, session_id: &str) -> Result<(), ApiError> {
    let tasks = state
        .store
        .list_session_tasks(session_id)
        .await
        .map_err(ApiError::from_store)?;
    let now = now_ms();
    for task in tasks.into_iter().filter(|t| t.state == STATE_ACTIVE) {
        state
            .store
            .set_session_task_state(&task.id, STATE_PAUSED, None, now)
            .await
            .map_err(ApiError::from_store)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expectation_parses_query_pairs_and_rejects_garbage() {
        let mut query = HashMap::new();
        query.insert("expectedEpoch".to_string(), "3".to_string());
        query.insert("expectedLastSeq".to_string(), "17".to_string());
        let parsed = FenceExpectation::from_query(&query).unwrap();
        assert_eq!(parsed.epoch, Some(3));
        assert_eq!(parsed.last_seq, Some(17));
        assert!(!parsed.is_empty());

        let empty = FenceExpectation::from_query(&HashMap::new()).unwrap();
        assert!(empty.is_empty());

        query.insert("expectedEpoch".to_string(), "x".to_string());
        assert_eq!(
            FenceExpectation::from_query(&query).unwrap_err().code,
            "invalid_request"
        );
        assert_eq!(
            FenceExpectation::from_parts(Some(-1), None)
                .unwrap_err()
                .code,
            "invalid_request"
        );
    }
}
