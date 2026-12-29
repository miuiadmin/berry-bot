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
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use tokio::sync::{Mutex, oneshot};

use crate::permission_rules::{PermissionRuleContext, PermissionRules, Subject, subject_of};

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

/// Shared pending-permission table, and the rules the sessions' "always
/// allow" answers left behind ([`crate::permission_rules`]).
#[derive(Debug, Default)]
pub struct PermissionBroker {
    pending: Mutex<HashMap<BrokerKey, PendingPermission>>,
    next_generation: AtomicU64,
    rules: PermissionRules,
}

impl PermissionBroker {
    /// A broker whose rules outlive the process: kept under `state_dir`
    /// (`permission-rules.json`); [`PermissionBroker::new`] keeps them for
    /// this process only.
    pub fn with_state_dir(state_dir: Option<PathBuf>) -> Self {
        Self {
            rules: PermissionRules::open(state_dir),
            ..Self::default()
        }
    }

    pub fn new() -> Self {
        Self::default()
    }

    /// What a request is about, as its record says.
    pub fn subject<'a>(&self, title: Option<&'a str>, input: Option<&'a Value>) -> Subject<'a> {
        subject_of(title, input)
    }

    /// Whether the sensitive-path valve guards a request: it is put to the
    /// person every time, whatever rule or mode would answer it otherwise.
    pub fn guarded(&self, title: Option<&str>, input: Option<&Value>) -> bool {
        self.guarded_with(None, title, input)
    }

    pub fn guarded_with(
        &self,
        cwd: Option<&Path>,
        title: Option<&str>,
        input: Option<&Value>,
    ) -> bool {
        subject_of(title, input).sensitive_with(cwd)
    }

    /// Whether an "always allow" the person gave this session earlier answers
    /// the request — in the same mode/cwd, and only when the valve does not guard it.
    pub fn rule_allows(
        &self,
        session_id: &str,
        title: Option<&str>,
        input: Option<&Value>,
    ) -> bool {
        self.rule_allows_with(session_id, &PermissionRuleContext::default(), title, input)
    }

    pub fn rule_allows_with(
        &self,
        session_id: &str,
        ctx: &PermissionRuleContext<'_>,
        title: Option<&str>,
        input: Option<&Value>,
    ) -> bool {
        let subject = subject_of(title, input);
        !subject.sensitive_with(ctx.cwd) && self.rules.allows_with(session_id, ctx, &subject)
    }

    /// Record what an "always allow" for the request leaves behind for the
    /// session; `false` when it leaves nothing (a guarded request, an
    /// unparseable command, a tool-only request) and the answer counted for
    /// this one time only.
    pub fn record_rule(
        &self,
        session_id: &str,
        title: Option<&str>,
        input: Option<&Value>,
    ) -> bool {
        self.record_rule_with(session_id, &PermissionRuleContext::default(), title, input)
    }

    pub fn record_rule_with(
        &self,
        session_id: &str,
        ctx: &PermissionRuleContext<'_>,
        title: Option<&str>,
        input: Option<&Value>,
    ) -> bool {
        self.rules
            .record_with(session_id, ctx, &subject_of(title, input))
    }

    /// The rules a session has been given.
    pub fn rules_of(&self, session_id: &str) -> Vec<crate::permission_rules::Rule> {
        self.rules.rules_of(session_id)
    }

    /// Forget a session's "always allow" rules (session dropped / deleted).
    pub fn forget_rules(&self, session_id: &str) -> bool {
        self.rules.forget(session_id)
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

    /// Whether a permission of this session is waiting for the person.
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

    #[test]
    fn an_always_allow_answers_later_turns_unless_the_valve_guards_them() {
        let broker = PermissionBroker::new();
        let bash = |command: &str| {
            (
                Some("Bash"),
                Some(serde_json::json!({ "command": command })),
            )
        };
        let (title, input) = bash("git commit -m \"a\"");
        assert!(!broker.rule_allows("s1", title, input.as_ref()));
        assert!(broker.record_rule("s1", title, input.as_ref()));
        // Same exact request in a later turn: answered by the rule.
        assert!(broker.rule_allows("s1", title, input.as_ref()));
        // Different arguments are not what was approved.
        let (other_title, other_input) = bash("git commit -m \"later turn\"");
        assert!(!broker.rule_allows("s1", other_title, other_input.as_ref()));
        assert!(!broker.rule_allows("s2", title, input.as_ref()));
        // Guarded: asked every time, whatever was allowed before.
        let (title, input) = bash("cat ~/.ssh/id_rsa");
        assert!(broker.guarded(title, input.as_ref()));
        assert!(!broker.rule_allows("s1", title, input.as_ref()));
        assert!(!broker.record_rule("s1", title, input.as_ref()));
        assert_eq!(broker.rules_of("s1").len(), 1);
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
