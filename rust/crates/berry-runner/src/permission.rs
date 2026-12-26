//! Pending permission requests shared between ACP adapter turns and the hub
//! WebSocket connection.
//!
//! In `defer` permission mode an ACP adapter turn registers a waiter for each
//! `session/request_permission` (keyed by `(session_id, request_id)` carried
//! in the `permission.requested` event and response command) and awaits a
//! decision. The hub connection receives `hub.command.respond_permission` and
//! calls [`PermissionBroker::resolve`] with the session and request ids; a
//! decision addressed to a different session never resolves another session's
//! waiter even when the `request_id` collides.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use tokio::sync::{Mutex, oneshot};

/// Key identifying a pending waiter: `(session_id, request_id)`.
type BrokerKey = (String, String);

fn broker_key(session_id: &str, request_id: &str) -> BrokerKey {
    (session_id.to_string(), request_id.to_string())
}

/// Decision delivered by the hub/client for a pending permission request.
#[derive(Debug, Clone, Default)]
pub struct PermissionDecision {
    /// Chosen option id. `None` cancels the request.
    pub option_id: Option<String>,
    /// Free-form client payload (e.g. a cancellation reason).
    pub payload: Option<Value>,
}

/// A registered permission waiter: the decision receiver plus the generation
/// token used to clean up without clobbering a newer registration for the
/// same `(session_id, request_id)`.
#[derive(Debug)]
pub struct PermissionRegistration {
    pub receiver: oneshot::Receiver<PermissionDecision>,
    pub generation: u64,
}

#[derive(Debug)]
struct PendingPermission {
    generation: u64,
    tx: oneshot::Sender<PermissionDecision>,
}

/// Shared pending-permission table.
#[derive(Debug, Default)]
pub struct PermissionBroker {
    pending: Mutex<HashMap<BrokerKey, PendingPermission>>,
    next_generation: AtomicU64,
}

impl PermissionBroker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a waiter for `(session_id, request_id)`. Await
    /// [`PermissionRegistration::receiver`] for the decision; call
    /// [`PermissionBroker::cancel_registration`] when the wait ends without a
    /// decision (timeout / turn cancel).
    pub async fn register(
        &self,
        session_id: impl Into<String>,
        request_id: impl Into<String>,
    ) -> PermissionRegistration {
        let key = (session_id.into(), request_id.into());
        let generation = self.next_generation.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, receiver) = oneshot::channel();
        let mut guard = self.pending.lock().await;
        guard.insert(key, PendingPermission { generation, tx });
        PermissionRegistration {
            receiver,
            generation,
        }
    }

    /// Resolve a pending request for `(session_id, request_id)`. Returns
    /// `true` when a waiter was notified; a mismatched session leaves the
    /// waiter registered and returns `false`.
    pub async fn resolve(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<String>,
        payload: Option<Value>,
    ) -> bool {
        let pending = {
            let mut guard = self.pending.lock().await;
            guard.remove(&broker_key(session_id, request_id))
        };
        match pending {
            Some(pending) => pending
                .tx
                .send(PermissionDecision { option_id, payload })
                .is_ok(),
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

    /// Number of requests currently awaiting a decision.
    pub async fn pending_count(&self) -> usize {
        self.pending.lock().await.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resolve_delivers_decision_and_removes_entry() {
        let broker = PermissionBroker::new();
        let registration = broker.register("sess-1", "perm-1").await;
        assert_eq!(broker.pending_count().await, 1);
        assert!(
            broker
                .resolve(
                    "sess-1",
                    "perm-1",
                    Some("allow".into()),
                    Some(serde_json::json!({"k": 1}))
                )
                .await
        );
        assert_eq!(broker.pending_count().await, 0);
        let decision = registration.receiver.await.expect("decision delivered");
        assert_eq!(decision.option_id.as_deref(), Some("allow"));
        assert_eq!(decision.payload, Some(serde_json::json!({"k": 1})));
        // Second resolve has no waiter.
        assert!(
            !broker
                .resolve("sess-1", "perm-1", Some("allow".into()), None)
                .await
        );
    }

    #[tokio::test]
    async fn resolve_unknown_request_returns_false() {
        let broker = PermissionBroker::new();
        assert!(
            !broker
                .resolve("sess-1", "missing", Some("allow".into()), None)
                .await
        );
    }

    #[tokio::test]
    async fn same_request_id_in_different_sessions_is_isolated() {
        let broker = PermissionBroker::new();
        let mut a = broker.register("sess-a", "perm-1").await;
        let b = broker.register("sess-b", "perm-1").await;
        assert_eq!(broker.pending_count().await, 2);

        // Wrong session (including a third unknown session) must not resolve
        // either waiter and must leave both entries registered.
        assert!(
            !broker
                .resolve("sess-other", "perm-1", Some("allow".into()), None)
                .await
        );
        assert_eq!(broker.pending_count().await, 2);

        // Resolving with sess-b only wakes sess-b.
        assert!(
            broker
                .resolve("sess-b", "perm-1", Some("deny".into()), None)
                .await
        );
        assert_eq!(broker.pending_count().await, 1);
        let decision_b = b.receiver.await.expect("sess-b decision");
        assert_eq!(decision_b.option_id.as_deref(), Some("deny"));
        assert!(
            matches!(
                a.receiver.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ),
            "sess-a must still be pending"
        );

        // sess-a still resolves with its own session.
        assert!(
            broker
                .resolve("sess-a", "perm-1", Some("allow".into()), None)
                .await
        );
        let decision_a = a.receiver.await.expect("sess-a decision");
        assert_eq!(decision_a.option_id.as_deref(), Some("allow"));
        assert_eq!(broker.pending_count().await, 0);
    }

    #[tokio::test]
    async fn cancel_registration_only_matches_its_generation() {
        let broker = PermissionBroker::new();
        let first = broker.register("sess-1", "perm-x").await;
        let second = broker.register("sess-1", "perm-x").await;
        // The newer registration replaced the first waiter.
        assert!(first.receiver.await.is_err());
        // Cancelling with the stale generation must not remove the new waiter.
        assert!(
            !broker
                .cancel_registration("sess-1", "perm-x", first.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 1);
        assert!(
            broker
                .cancel_registration("sess-1", "perm-x", second.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 0);
        assert!(second.receiver.await.is_err());
    }

    #[tokio::test]
    async fn cancel_registration_is_scoped_to_session() {
        let broker = PermissionBroker::new();
        let a = broker.register("sess-a", "perm-x").await;
        let b = broker.register("sess-b", "perm-x").await;
        // Same request id + generation but wrong session must not cancel.
        assert!(
            !broker
                .cancel_registration("sess-other", "perm-x", a.generation)
                .await
        );
        assert!(
            !broker
                .cancel_registration("sess-b", "perm-x", a.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 2);
        assert!(
            broker
                .cancel_registration("sess-a", "perm-x", a.generation)
                .await
        );
        assert_eq!(broker.pending_count().await, 1);
        assert!(a.receiver.await.is_err());
        // b is untouched and can still be resolved.
        assert!(
            broker
                .resolve("sess-b", "perm-x", Some("allow".into()), None)
                .await
        );
        let decision_b = b.receiver.await.expect("sess-b decision");
        assert_eq!(decision_b.option_id.as_deref(), Some("allow"));
    }

    #[tokio::test]
    async fn resolve_with_no_option_delivers_cancellation() {
        let broker = PermissionBroker::new();
        let registration = broker.register("sess-1", "perm-c").await;
        assert!(broker.resolve("sess-1", "perm-c", None, None).await);
        let decision = registration.receiver.await.expect("decision");
        assert_eq!(decision.option_id, None);
        assert_eq!(decision.payload, None);
    }
}
