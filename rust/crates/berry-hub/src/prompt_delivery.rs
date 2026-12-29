//! A prompt sent again by hand: `POST /api/v1/sessions/{id}/messages/
//! {message_id}/retry` — the rule ([`retry_prompt`]) and the shape of its
//! answer. The old hub had two ways here (`retryIndeterminateMessage` for a
//! row it could not settle, `deliverQueuedMessageNow` for a waiting one); on
//! this hub the queue is the hub's own, and both are this one.

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::{Json, Router};
use berry_store::SessionRow;
use serde::Serialize;

use crate::error::ApiError;
use crate::http::{fetch_session_for_caller, require_client};
use crate::queue::{self, TASK_PROMPT_PREFIX};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route(
        "/api/v1/sessions/{id}/messages/{message_id}/retry",
        axum::routing::post(retry),
    )
}

/// What came of a person's "send it again" ([`retry_prompt`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RetryVerdict {
    /// No prompt of that id to send: none was ever written, or the person
    /// took it back already.
    NotFound,
    /// An agent took it already, and when.
    Invoked { local_id: String, invoked_at: i64 },
    /// It waits in the queue already — handed out here and now when its
    /// session is idle, rather than on the reconciler's next round.
    AlreadyQueued { local_id: String },
    /// Not the person's to send again now: on its way to a turn, or a task's
    /// (a task sends its prompt again by itself).
    NotNow { local_id: String },
    /// Back on the queue, said with `prompt.requeued`.
    Retried { local_id: String },
}

/// A prompt that never reached an agent goes back on its session's queue and
/// is handed out at once when the session is idle: one `lost` with no queue
/// row behind it, or one handed out that no agent ever took. The answer is
/// read from the record, never from what a page saw: a prompt an agent took
/// is [`RetryVerdict::Invoked`], one waiting is
/// [`RetryVerdict::AlreadyQueued`], and one on its way to a turn right now is
/// [`RetryVerdict::NotNow`] — so nothing is ever sent twice by asking again.
pub async fn retry_prompt(
    state: &AppState,
    session: &SessionRow,
    client_message_id: &str,
) -> Result<RetryVerdict, ApiError> {
    let _gate = state.queue_gate.lock().await;
    let session_id = &session.id;
    if let Some(waiting) = state
        .store
        .find_queued_prompt(session_id, client_message_id)
        .await
        .map_err(ApiError::from_store)?
    {
        queue::dispatch_next_queued_locked(state, session_id).await;
        return Ok(RetryVerdict::AlreadyQueued {
            local_id: waiting.client_message_id,
        });
    }
    // By the id a page knows it under — its own or the one it was sent as.
    let Some(row) = state
        .store
        .find_message_by_local_id(session_id, client_message_id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Ok(RetryVerdict::NotFound);
    };
    let local_id = row
        .local_id
        .clone()
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| row.id.clone());
    if row.role.as_deref() != Some("user") {
        return Ok(RetryVerdict::NotFound);
    }
    if row.invoked_at.is_some() || row.delivery_state == "invoked" {
        return Ok(RetryVerdict::Invoked {
            local_id,
            invoked_at: row.invoked_at.unwrap_or(row.created_at),
        });
    }
    // Taken back by the person, or given up on as far as this hub is
    // concerned: a cancelled row never comes back.
    if row.delivery_state == "cancelled" {
        return Ok(RetryVerdict::NotFound);
    }
    if row.id.starts_with(TASK_PROMPT_PREFIX)
        || queue::active_turn(state, session_id)
            .await
            .is_some_and(|turn| turn.prompt_message_id.as_deref() == Some(row.id.as_str()))
    {
        return Ok(RetryVerdict::NotNow { local_id });
    }
    match queue::take_back_untaken_prompt(state, session_id, &row.id, Some(&local_id), "retry")
        .await
    {
        Ok(true) => {}
        Ok(false) => return Ok(RetryVerdict::NotFound),
        Err(err) => return Err(err),
    }
    queue::dispatch_next_queued_locked(state, session_id).await;
    Ok(RetryVerdict::Retried { local_id })
}

/// The answer of a retry: always 200, because every word of `status` is
/// something a page acts on — `retried` (back on the queue, said with
/// `prompt.requeued`, and handed out now when the session is idle), `queued`
/// (it was waiting already, and is handed out now likewise), `invoked` (an
/// agent took it already; `invokedAt` says when), `not_now` (on its way to a
/// turn at this moment, or a task's own to send again) or `not_found`
/// (nothing of it to send: never written, or taken back).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RetryResponse {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    local_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invoked_at: Option<i64>,
}

impl From<RetryVerdict> for RetryResponse {
    fn from(verdict: RetryVerdict) -> Self {
        match verdict {
            RetryVerdict::NotFound => Self {
                status: "not_found",
                local_id: None,
                invoked_at: None,
            },
            RetryVerdict::Invoked {
                local_id,
                invoked_at,
            } => Self {
                status: "invoked",
                local_id: Some(local_id),
                invoked_at: Some(invoked_at),
            },
            RetryVerdict::AlreadyQueued { local_id } => Self {
                status: "queued",
                local_id: Some(local_id),
                invoked_at: None,
            },
            RetryVerdict::NotNow { local_id } => Self {
                status: "not_now",
                local_id: Some(local_id),
                invoked_at: None,
            },
            RetryVerdict::Retried { local_id } => Self {
                status: "retried",
                local_id: Some(local_id),
                invoked_at: None,
            },
        }
    }
}

/// `POST /api/v1/sessions/{id}/messages/{messageId}/retry` (client auth +
/// namespace check) -> [`RetryResponse`].
async fn retry(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path((id, message_id)): Path<(String, String)>,
) -> Result<Json<RetryResponse>, ApiError> {
    let caller = require_client(&state, &headers).await?;
    let session = fetch_session_for_caller(&state, &caller, &id).await?;
    let verdict = retry_prompt(&state, &session, message_id.trim()).await?;
    Ok(Json(RetryResponse::from(verdict)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_verdict_is_said_in_the_answer() {
        let said = |verdict: RetryVerdict| {
            serde_json::to_value(RetryResponse::from(verdict)).expect("serializable")
        };
        assert_eq!(
            said(RetryVerdict::NotFound),
            serde_json::json!({ "status": "not_found" })
        );
        assert_eq!(
            said(RetryVerdict::Invoked {
                local_id: "local-1".into(),
                invoked_at: 42
            }),
            serde_json::json!({ "status": "invoked", "localId": "local-1", "invokedAt": 42 })
        );
        assert_eq!(
            said(RetryVerdict::AlreadyQueued {
                local_id: "local-1".into()
            }),
            serde_json::json!({ "status": "queued", "localId": "local-1" })
        );
        assert_eq!(
            said(RetryVerdict::NotNow {
                local_id: "local-1".into()
            }),
            serde_json::json!({ "status": "not_now", "localId": "local-1" })
        );
        assert_eq!(
            said(RetryVerdict::Retried {
                local_id: "local-1".into()
            }),
            serde_json::json!({ "status": "retried", "localId": "local-1" })
        );
    }
}
