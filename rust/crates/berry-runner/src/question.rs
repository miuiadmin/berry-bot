//! Pending question requests shared between adapter turns and the hub
//! WebSocket connection.
//!
//! When an ACP agent issues a form elicitation (`elicitation/create`), a
//! `cursor/ask_question` extension request, or a Codex app-server
//! question/elicitation request, the adapter registers a waiter keyed by
//! `(session_id, request_id)` carried in the `question.requested` event and
//! awaits an answer. The hub connection receives `hub.command.respond_question`
//! and calls [`QuestionBroker::resolve`] with the session and request ids so a
//! response addressed to another session can never answer this session's
//! question.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use tokio::sync::{Mutex, oneshot};

/// Key identifying a pending waiter: `(session_id, request_id)`.
type BrokerKey = (String, String);

fn broker_key(session_id: &str, request_id: &str) -> BrokerKey {
    (session_id.to_string(), request_id.to_string())
}

/// Decision delivered by the hub/client for a pending question request.
#[derive(Debug, Clone, Default)]
pub struct QuestionDecision {
    /// Client-supplied answer payload. `Some` = answered; `None` declines.
    pub answers: Option<Value>,
}

/// A registered question waiter: the decision receiver plus the generation
/// token used to clean up without clobbering a newer registration for the
/// same `(session_id, request_id)`.
#[derive(Debug)]
pub struct QuestionRegistration {
    pub receiver: oneshot::Receiver<QuestionDecision>,
    pub generation: u64,
}

#[derive(Debug)]
struct PendingQuestion {
    generation: u64,
    tx: oneshot::Sender<QuestionDecision>,
}

/// Shared pending-question table.
#[derive(Debug, Default)]
pub struct QuestionBroker {
    pending: Mutex<HashMap<BrokerKey, PendingQuestion>>,
    next_generation: AtomicU64,
}

impl QuestionBroker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a waiter for `(session_id, request_id)`. Await
    /// [`QuestionRegistration::receiver`] for the decision; call
    /// [`QuestionBroker::cancel_registration`] when the wait ends without an
    /// answer (timeout / turn cancel).
    pub async fn register(
        &self,
        session_id: impl Into<String>,
        request_id: impl Into<String>,
    ) -> QuestionRegistration {
        let key = (session_id.into(), request_id.into());
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, receiver) = oneshot::channel();
        let mut guard = self.pending.lock().await;
        guard.insert(key, PendingQuestion { generation, tx });
        QuestionRegistration {
            receiver,
            generation,
        }
    }

    /// Resolve a pending question for `(session_id, request_id)`. Returns
    /// `true` when a waiter was notified; a mismatched session leaves the
    /// waiter registered and returns `false`. `answers: None` delivers a
    /// decline.
    pub async fn resolve(
        &self,
        session_id: &str,
        request_id: &str,
        answers: Option<Value>,
    ) -> bool {
        let pending = {
            let mut guard = self.pending.lock().await;
            guard.remove(&broker_key(session_id, request_id))
        };
        match pending {
            Some(pending) => pending.tx.send(QuestionDecision { answers }).is_ok(),
            None => false,
        }
    }

    /// Drop a pending registration if it is still the one identified by
    /// `generation`. Used when the waiter times out or is cancelled.
    pub async fn cancel_registration(
        &self,
        session_id: &str,
        request_id: &str,
        generation: u64,
    ) -> bool {
        let key = broker_key(session_id, request_id);
        let mut guard = self.pending.lock().await;
        let matches = guard
            .get(&key)
            .map(|pending| pending.generation == generation)
            .unwrap_or(false);
        if matches {
            guard.remove(&key);
        }
        matches
    }

    /// Drop every pending waiter (e.g. when the hub connection ends). Waiting
    /// receivers wake with a channel error.
    pub async fn cancel_all(&self) -> usize {
        let mut guard = self.pending.lock().await;
        let count = guard.len();
        guard.clear();
        count
    }

    /// Number of questions currently awaiting an answer.
    pub async fn pending_count(&self) -> usize {
        self.pending.lock().await.len()
    }

    /// Whether a question of this session is waiting for the person.
    pub async fn waiting_on(&self, session_id: &str) -> bool {
        self.pending
            .lock()
            .await
            .keys()
            .any(|(owner, _)| owner == session_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resolve_delivers_answers_and_removes_entry() {
        let broker = QuestionBroker::new();
        let registration = broker.register("sess-1", "q-1").await;
        assert_eq!(broker.pending_count().await, 1);
        assert!(
            broker
                .resolve("sess-1", "q-1", Some(serde_json::json!({"choice": "A"})))
                .await
        );
        assert_eq!(broker.pending_count().await, 0);
        let decision = registration.receiver.await.expect("decision delivered");
        assert_eq!(decision.answers, Some(serde_json::json!({"choice": "A"})));
        // Second resolve has no waiter.
        assert!(
            !broker
                .resolve("sess-1", "q-1", Some(serde_json::json!({"choice": "B"})))
                .await
        );
    }

    #[tokio::test]
    async fn resolve_unknown_request_returns_false() {
        let broker = QuestionBroker::new();
        assert!(!broker.resolve("sess-1", "missing", None).await);
    }

    #[tokio::test]
    async fn same_request_id_in_different_sessions_is_isolated() {
        let broker = QuestionBroker::new();
        let mut a = broker.register("sess-a", "q-1").await;
        let b = broker.register("sess-b", "q-1").await;
        assert_eq!(broker.pending_count().await, 2);

        assert!(
            !broker
                .resolve(
                    "sess-other",
                    "q-1",
                    Some(serde_json::json!({"choice": "X"}))
                )
                .await
        );
        assert_eq!(broker.pending_count().await, 2);

        assert!(
            broker
                .resolve("sess-b", "q-1", Some(serde_json::json!({"choice": "B"})))
                .await
        );
        assert_eq!(broker.pending_count().await, 1);
        let decision_b = b.receiver.await.expect("sess-b decision");
        assert_eq!(decision_b.answers, Some(serde_json::json!({"choice": "B"})));
        assert!(
            matches!(
                a.receiver.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ),
            "sess-a must still be pending"
        );

        assert!(
            broker
                .resolve("sess-a", "q-1", Some(serde_json::json!({"choice": "A"})))
                .await
        );
        let decision_a = a.receiver.await.expect("sess-a decision");
        assert_eq!(decision_a.answers, Some(serde_json::json!({"choice": "A"})));
        assert_eq!(broker.pending_count().await, 0);
    }

    #[tokio::test]
    async fn cancel_registration_only_matches_its_generation() {
        let broker = QuestionBroker::new();
        let first = broker.register("sess-1", "q-x").await;
        let second = broker.register("sess-1", "q-x").await;
        // The newer registration replaced the first waiter.
        assert!(first.receiver.await.is_err());
        // Cancelling with the stale generation must not remove the new waiter.
        assert!(
            !broker
                .cancel_registration("sess-1", "q-x", first.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 1);
        assert!(
            broker
                .cancel_registration("sess-1", "q-x", second.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 0);
        assert!(second.receiver.await.is_err());
    }

    #[tokio::test]
    async fn cancel_registration_is_scoped_to_session() {
        let broker = QuestionBroker::new();
        let a = broker.register("sess-a", "q-x").await;
        let b = broker.register("sess-b", "q-x").await;
        assert!(
            !broker
                .cancel_registration("sess-other", "q-x", a.generation)
                .await
        );
        assert!(
            !broker
                .cancel_registration("sess-b", "q-x", a.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 2);
        assert!(
            broker
                .cancel_registration("sess-a", "q-x", a.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 1);
        assert!(a.receiver.await.is_err());
        assert!(
            broker
                .resolve("sess-b", "q-x", Some(serde_json::json!({"ok": true})))
                .await
        );
        let decision_b = b.receiver.await.expect("sess-b decision");
        assert_eq!(decision_b.answers, Some(serde_json::json!({"ok": true})));
    }

    #[tokio::test]
    async fn resolve_with_no_answers_delivers_decline() {
        let broker = QuestionBroker::new();
        let registration = broker.register("sess-1", "q-c").await;
        assert!(broker.resolve("sess-1", "q-c", None).await);
        let decision = registration.receiver.await.expect("decision");
        assert_eq!(decision.answers, None);
    }

    #[tokio::test]
    async fn cancel_all_drops_every_waiter() {
        let broker = QuestionBroker::new();
        let first = broker.register("sess-1", "q-a").await;
        let second = broker.register("sess-2", "q-b").await;
        assert_eq!(broker.pending_count().await, 2);
        assert_eq!(broker.cancel_all().await, 2);
        assert_eq!(broker.pending_count().await, 0);
        assert!(first.receiver.await.is_err());
        assert!(second.receiver.await.is_err());
        // A resolve after cancel_all has no waiter.
        assert!(!broker.resolve("sess-1", "q-a", None).await);
    }
}
