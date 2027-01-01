//! Receipts: the hub waits for a session's turn to end and posts the reply
//! back into the session that messaged it — a bot that opened a worker, or
//! pinged a peer, learns the answer without polling.
//!
//! The wait is a row in the database, not a wait inside a process: the
//! sender can end its turn, stop, or restart. Nothing polls the model. Two
//! kinds of thing settle a receipt, and only these: the hub seeing the
//! child's turn end (`turn.ended`), and, for a turn that ended while the hub
//! was not looking, evidence found on a later look — the child gone for a
//! grace period, its message gone, or the child idle ever since it took the
//! message. A look on a timer by itself never concludes anything: after a
//! restart the hub has heard nothing from any child, including ones in the
//! middle of a turn.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Mutex, MutexGuard};

use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::post;
use axum::{Json, Router};
use berry_protocol::bots::{
    BOT_MAX_PENDING_RECEIPTS, SESSION_RECEIPT_MAX_AGE_MS, SessionReceiptOutcome,
    format_session_receipt_message, session_receipt_message_local_id,
};
use berry_protocol::{
    BerryEvent, BerryEventPayload, RegisterSessionReceiptRequest, RegisterSessionReceiptResponse,
    SessionAvailability, SessionReceiptDto,
};
use berry_store::{NewSessionReceipt, SessionReceiptRow, SessionRow};

use crate::auth::Caller;
use crate::error::ApiError;
use crate::state::{AppState, now_ms};

/// How long a child that merely stopped being heard from is given to come
/// back before its silence is final: a restarted hub, a network gap, a
/// laptop that went to sleep. A child that says so itself is believed at
/// once.
const AWAY_GRACE_MS: i64 = 30 * 60_000;
/// How long a child that took the message has to sit idle — not thinking,
/// with nothing blocking it — before that is read as "its turn is over"
/// when no end of turn was seen. Long, on purpose: reporting a turn over
/// too early means the real reply is never forwarded.
const IDLE_AFTER_READ_MS: i64 = 2 * 60_000;
/// Cadence of the slow look while there is nothing to settle yet.
const TICK_MS: u64 = 60_000;
/// How many transcript rows after the task are read for its reply.
const REPLY_LOOKBACK_ROWS: i64 = 500;

/// What a session last reported about itself in this process. Only from
/// events: never from what the hub's cache happens to say after a restart.
#[derive(Clone, Copy, Debug, Default)]
struct Observed {
    thinking: bool,
    blocked: bool,
}

#[derive(Default)]
struct Inner {
    /// child session id → the receipts waiting on it.
    watched: HashMap<String, BTreeSet<String>>,
    observed: HashMap<String, Observed>,
    /// Since when a session has been continuously observed idle; dropped as
    /// soon as it is seen thinking.
    idle_since: HashMap<String, i64>,
    /// Receipts whose child is away with nothing settled yet: since when.
    away_since: HashMap<String, i64>,
    /// What the child did, once that is settled — kept so that a delivery
    /// that has to be tried again does not have to prove it twice.
    decided: HashMap<String, SessionReceiptOutcome>,
}

/// What the hub, in this process, is waiting for.
#[derive(Default)]
pub struct ReceiptTracker {
    inner: Mutex<Inner>,
}

/// How a look at a receipt came about. `TurnEnd`: the hub saw the child's
/// turn end. `Look`: anything else — the timer, a registration — which by
/// itself proves nothing.
#[derive(Clone, Copy, PartialEq)]
enum Signal {
    Look,
    TurnEnd,
}

pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/sessions/{session_id}/receipts", post(register))
}

impl ReceiptTracker {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn track(&self, child: &str, receipt: &str) {
        self.lock()
            .watched
            .entry(child.to_string())
            .or_default()
            .insert(receipt.to_string());
    }

    fn untrack(&self, child: &str, receipt: &str) {
        let mut inner = self.lock();
        if let Some(set) = inner.watched.get_mut(child) {
            set.remove(receipt);
            if set.is_empty() {
                inner.watched.remove(child);
                // Nothing waits on this session any more: forget what it said.
                inner.observed.remove(child);
                inner.idle_since.remove(child);
            }
        }
        inner.away_since.remove(receipt);
        inner.decided.remove(receipt);
    }

    fn receipts_for(&self, child: &str) -> Vec<String> {
        self.lock()
            .watched
            .get(child)
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default()
    }

    /// Record what a session said, without acting on it.
    fn note(&self, session_id: &str, state: Observed, now: i64) {
        let mut inner = self.lock();
        inner.observed.insert(session_id.to_string(), state);
        if state.thinking {
            inner.idle_since.remove(session_id);
        } else {
            inner
                .idle_since
                .entry(session_id.to_string())
                .or_insert(now);
        }
    }

    /// Children a parent is still waiting on (newest first).
    pub async fn children_of(&self, state: &AppState, parent: &str) -> Vec<String> {
        match state
            .store
            .list_session_receipts(Some(parent), None, Some(&["pending", "delivering"]))
            .await
        {
            Ok(receipts) => receipts
                .into_iter()
                .rev()
                .map(|receipt| receipt.child_session_id)
                .collect(),
            Err(_) => Vec::new(),
        }
    }

    /// Load what a previous hub process left waiting and settle what
    /// already finished.
    pub async fn load(&self, state: &AppState) {
        let now = now_ms();
        let receipts = match state
            .store
            .list_session_receipts(None, None, Some(&["pending", "delivering"]))
            .await
        {
            Ok(receipts) => receipts,
            Err(err) => {
                tracing::warn!(error = %err, "receipts left waiting could not be read");
                return;
            }
        };
        for receipt in receipts {
            // The previous process claimed this receipt and died before
            // recording how it went. The message is the record: if it is in
            // the parent's transcript the receipt went out, and if it is not,
            // the receipt is still to be delivered.
            if receipt.state == "delivering" {
                let sent = parent_has_message(state, &receipt).await.unwrap_or(false);
                let settled = if sent {
                    state
                        .store
                        .set_session_receipt_state(&receipt.id, "delivered", None, Some(now))
                        .await
                } else {
                    state
                        .store
                        .set_session_receipt_state(&receipt.id, "pending", None, None)
                        .await
                };
                if let Err(err) = settled {
                    tracing::warn!(error = %err, receipt_id = %receipt.id, "a receipt left mid-delivery could not be settled");
                }
                if sent {
                    continue;
                }
            }
            self.track(&receipt.child_session_id, &receipt.id);
        }
        if let Err(err) = state
            .store
            .delete_settled_session_receipts_before(now - SESSION_RECEIPT_MAX_AGE_MS)
            .await
        {
            tracing::warn!(error = %err, "settled receipts could not be pruned");
        }
    }

    /// Make a receipt for `(child, parent, message)`. The same one twice is
    /// the first receipt again.
    pub async fn register(
        &self,
        state: &AppState,
        child: &SessionRow,
        req: RegisterSessionReceiptRequest,
    ) -> Result<SessionReceiptRow, ApiError> {
        if let Some(existing) = state
            .store
            .find_session_receipt(&child.id, &req.parent_session_id, &req.task_local_id)
            .await
            .map_err(ApiError::from_store)?
        {
            self.track_if_live(&existing);
            return Ok(existing);
        }
        if state
            .store
            .count_pending_session_receipts(&req.parent_session_id)
            .await
            .map_err(ApiError::from_store)?
            >= BOT_MAX_PENDING_RECEIPTS as i64
        {
            return Err(ApiError::conflict(
                "too_many_pending_receipts",
                format!(
                    "at most {BOT_MAX_PENDING_RECEIPTS} receipts may wait on one session at a time"
                ),
            ));
        }
        let receipt = state
            .store
            .insert_session_receipt(NewSessionReceipt {
                namespace: child.namespace.clone(),
                child_session_id: child.id.clone(),
                parent_session_id: req.parent_session_id.clone(),
                task_local_id: req.task_local_id.trim().to_string(),
                kind: req.kind.trim().to_string(),
            })
            .await
            .map_err(ApiError::from_store)?;
        self.track(&receipt.child_session_id, &receipt.id);
        Ok(receipt)
    }

    fn track_if_live(&self, receipt: &SessionReceiptRow) {
        if matches!(receipt.state.as_str(), "pending" | "delivering") {
            self.track(&receipt.child_session_id, &receipt.id);
        }
    }

    /// A turn event of a session arrived, after the hub applied it: what it
    /// says about the session is noted, and a turn that ended settles what
    /// waited on it. Off the event's path.
    pub fn turn_arrived(&self, state: &AppState, session_id: &str, event: &BerryEvent) {
        if !matches!(
            event.payload,
            BerryEventPayload::TurnStarted { .. } | BerryEventPayload::TurnEnded { .. }
        ) {
            return;
        }
        let state = state.clone();
        let session_id = session_id.to_string();
        let event = event.clone();
        tokio::spawn(async move {
            state.receipts.on_event(&state, &session_id, &event).await;
        });
    }

    /// Whether a session is held up (a request it waits on) changed: noted
    /// for the next look at what waits on it.
    pub fn blocked_changed(&self, session_id: &str, blocked: bool) {
        let inner = self.lock();
        if !inner.watched.contains_key(session_id) {
            return;
        }
        let thinking = inner
            .observed
            .get(session_id)
            .map(|observed| observed.thinking)
            .unwrap_or(false);
        drop(inner);
        self.note(session_id, Observed { thinking, blocked }, now_ms());
    }

    /// Whether nothing is waited on: then an event carries nothing to do.
    fn is_quiet(&self) -> bool {
        self.lock().watched.is_empty()
    }

    async fn on_event(&self, state: &AppState, session_id: &str, event: &BerryEvent) {
        if !self.lock().watched.contains_key(session_id) {
            return;
        }
        let now = now_ms();
        let mut turn_ended = false;
        match &event.payload {
            BerryEventPayload::TurnStarted { .. } => {
                let blocked = self
                    .lock()
                    .observed
                    .get(session_id)
                    .map(|observed| observed.blocked)
                    .unwrap_or(false);
                self.note(
                    session_id,
                    Observed {
                        thinking: true,
                        blocked,
                    },
                    now,
                );
            }
            BerryEventPayload::TurnEnded { .. } => {
                let blocked = self
                    .lock()
                    .observed
                    .get(session_id)
                    .map(|observed| observed.blocked)
                    .unwrap_or(false);
                self.note(
                    session_id,
                    Observed {
                        thinking: false,
                        blocked,
                    },
                    now,
                );
                turn_ended = true;
            }
            _ => {}
        }
        if !turn_ended {
            return;
        }
        for receipt_id in self.receipts_for(session_id) {
            self.look(state, &receipt_id, Signal::TurnEnd).await;
        }
    }

    /// The child's session was archived: that is a final turn boundary —
    /// report what it wrote without waiting to see whether it comes back. A
    /// message it never read keeps waiting for it.
    pub async fn session_ended(&self, state: &AppState, session_id: &str) {
        for receipt_id in self.receipts_for(session_id) {
            self.look(state, &receipt_id, Signal::TurnEnd).await;
        }
    }

    /// The parent takes receipts again (a bot resumed): what was held for
    /// it goes out now.
    pub async fn release_held(&self, state: &AppState, parent: &str) {
        let receipts = match state
            .store
            .list_session_receipts(Some(parent), None, Some(&["pending"]))
            .await
        {
            Ok(receipts) => receipts,
            Err(err) => {
                tracing::warn!(error = %err, "held receipts could not be read");
                return;
            }
        };
        for receipt in receipts {
            self.look(state, &receipt.id, Signal::Look).await;
        }
    }

    /// A session is gone: nothing that waited on it, or that it waited
    /// for, can be settled any more.
    pub async fn forget_session(&self, state: &AppState, session_id: &str) {
        for receipt_id in self.receipts_for(session_id) {
            if let Err(err) = state
                .store
                .set_session_receipt_state(&receipt_id, "failed", None, None)
                .await
            {
                tracing::warn!(error = %err, receipt_id, "a receipt of a session gone could not be closed");
            }
            self.untrack(session_id, &receipt_id);
        }
        let others = match state
            .store
            .list_session_receipts(Some(session_id), None, Some(&["pending", "delivering"]))
            .await
        {
            Ok(receipts) => receipts,
            Err(_) => return,
        };
        for receipt in others {
            let _ = state
                .store
                .set_session_receipt_state(&receipt.id, "failed", None, None)
                .await;
            self.untrack(&receipt.child_session_id, &receipt.id);
        }
    }

    /// One slow look at everything waited on. Concludes nothing by itself.
    pub async fn tick(&self, state: &AppState) {
        let children: Vec<String> = self.lock().watched.keys().cloned().collect();
        for child in children {
            for receipt_id in self.receipts_for(&child) {
                self.look(state, &receipt_id, Signal::Look).await;
            }
        }
    }

    /// How long the child has been away with this receipt unresolved; 0
    /// while it is reachable. The clock starts the first time it is seen
    /// away.
    fn away_for(&self, receipt_id: &str, child_reachable: bool, now: i64) -> i64 {
        let mut inner = self.lock();
        if child_reachable {
            inner.away_since.remove(receipt_id);
            return 0;
        }
        let since = *inner
            .away_since
            .entry(receipt_id.to_string())
            .or_insert(now);
        now - since
    }

    /// Whether the child took the message and has been observed idle ever
    /// since — for long enough to call its turn over. Idle means not
    /// thinking, reachable, and with nothing blocking it.
    fn idle_after_reading(
        &self,
        child: &str,
        reachable: bool,
        taken_at: Option<i64>,
        now: i64,
    ) -> bool {
        if !reachable {
            return false;
        }
        let inner = self.lock();
        let Some(observed) = inner.observed.get(child) else {
            return false;
        };
        if observed.thinking || observed.blocked {
            return false;
        }
        let Some(since) = inner.idle_since.get(child) else {
            return false;
        };
        // Idle since before it took the message says nothing about the message.
        let Some(taken_at) = taken_at else {
            return false;
        };
        *since >= taken_at && now - *since >= IDLE_AFTER_READ_MS
    }

    async fn look(&self, state: &AppState, receipt_id: &str, signal: Signal) {
        let Some(receipt) = state
            .store
            .get_session_receipt(receipt_id)
            .await
            .ok()
            .flatten()
        else {
            // The row is gone: nothing is waited for.
            let children: Vec<String> = self
                .lock()
                .watched
                .iter()
                .filter(|(_, set)| set.contains(receipt_id))
                .map(|(child, _)| child.clone())
                .collect();
            for child in children {
                self.untrack(&child, receipt_id);
            }
            return;
        };
        if receipt.state != "pending" {
            return;
        }
        if let Err(err) = self.look_pending(state, &receipt, signal).await {
            tracing::warn!(error = %err, receipt_id, "a receipt could not be looked at");
        }
    }

    /// [`Self::look`] on a receipt that is `pending`. `Ok(None)` when the
    /// look found nothing to do.
    async fn look_pending(
        &self,
        state: &AppState,
        receipt: &SessionReceiptRow,
        signal: Signal,
    ) -> Result<Option<()>, ApiError> {
        let now = now_ms();
        if now - receipt.created_at > SESSION_RECEIPT_MAX_AGE_MS {
            self.close(state, &receipt.id, "expired").await?;
            return Ok(Some(()));
        }
        // A previous attempt may have persisted the message and then failed
        // before recording it: the message is the record.
        if parent_has_message(state, receipt).await? {
            self.close(state, &receipt.id, "delivered").await?;
            return Ok(Some(()));
        }
        let child = state
            .store
            .get_session(&receipt.child_session_id)
            .await
            .map_err(ApiError::from_store)?;
        let reachable = match &child {
            Some(child) => child.status != "archived" && child_reachable(state, child).await,
            None => false,
        };
        let away_for = self.away_for(&receipt.id, reachable, now);
        let thinking = self
            .lock()
            .observed
            .get(&receipt.child_session_id)
            .map(|observed| observed.thinking)
            .unwrap_or(false);
        let decided = self.lock().decided.get(&receipt.id).cloned();
        if thinking && signal != Signal::TurnEnd && decided.is_none() {
            // Still working; the end of its turn will call again.
            return Ok(None);
        }
        let outcome = match decided {
            Some(outcome) => Some(outcome),
            None => {
                let found = compute_outcome(state, receipt, reachable).await?;
                match signal {
                    Signal::TurnEnd => found,
                    Signal::Look => {
                        // What a look may conclude is bounded by evidence.
                        if away_for >= AWAY_GRACE_MS {
                            match found {
                                Some(
                                    outcome @ (SessionReceiptOutcome::Replied { .. }
                                    | SessionReceiptOutcome::Died { .. }
                                    | SessionReceiptOutcome::Canceled),
                                ) => Some(outcome),
                                Some(SessionReceiptOutcome::NoReply) | None => {
                                    Some(SessionReceiptOutcome::Died {
                                        reason: "it stopped before replying".to_string(),
                                    })
                                }
                                // A future `#[non_exhaustive]` outcome is not
                                // evidence that the child stopped.
                                _ => None,
                            }
                        } else if matches!(
                            found,
                            Some(
                                SessionReceiptOutcome::Canceled
                                    | SessionReceiptOutcome::Replied { .. }
                                    | SessionReceiptOutcome::NoReply
                            )
                        ) && self.idle_after_reading(
                            &receipt.child_session_id,
                            reachable,
                            taken_at(state, receipt).await?,
                            now,
                        ) {
                            found
                        } else {
                            None
                        }
                    }
                }
            }
        };
        let Some(outcome) = outcome else {
            return Ok(None);
        };
        self.lock()
            .decided
            .insert(receipt.id.clone(), outcome.clone());
        // A paused bot is not started by receipts: it has them when it resumes.
        if held(state, &receipt.parent_session_id).await? {
            return Ok(None);
        }
        let parent = state
            .store
            .get_session(&receipt.parent_session_id)
            .await
            .map_err(ApiError::from_store)?;
        match parent {
            Some(parent) if parent.status != "archived" => {}
            _ => {
                self.close(state, &receipt.id, "failed").await?;
                return Ok(Some(()));
            }
        }
        if !state
            .store
            .set_session_receipt_state(
                &receipt.id,
                "delivering",
                Some(
                    &serde_json::to_value(&outcome)
                        .map_err(|_| ApiError::internal("failed to serialize the outcome"))?,
                ),
                None,
            )
            .await
            .map_err(ApiError::from_store)?
        {
            return Ok(None);
        }
        let child_name = child
            .as_ref()
            .and_then(|child| child.title.as_deref().map(str::trim))
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| receipt.child_session_id.chars().take(8).collect());
        let text = format_session_receipt_message(&receipt.child_session_id, &child_name, &outcome);
        let local_id = session_receipt_message_local_id(&receipt.id);
        let sent = crate::http::dispatch_prompt(
            state,
            &Caller::Admin,
            &receipt.parent_session_id,
            &text,
            None,
            Some(&local_id),
            &[],
        )
        .await;
        match sent {
            Ok(_) => {
                self.close(state, &receipt.id, "delivered").await?;
            }
            Err(err) => {
                // The parent could not be reached just then; the next look tries again.
                tracing::warn!(error = %err, receipt_id = %receipt.id, "a receipt could not be delivered");
                let _ = state
                    .store
                    .set_session_receipt_state(&receipt.id, "pending", None, None)
                    .await;
            }
        }
        Ok(Some(()))
    }

    /// Settle a receipt and stop waiting on its child for it.
    async fn close(
        &self,
        state: &AppState,
        receipt_id: &str,
        state_name: &str,
    ) -> Result<(), ApiError> {
        let delivered_at = (state_name == "delivered").then(now_ms);
        let done = state
            .store
            .set_session_receipt_state(receipt_id, state_name, None, delivered_at)
            .await
            .map_err(ApiError::from_store)?;
        if done
            && let Some(receipt) = state
                .store
                .get_session_receipt(receipt_id)
                .await
                .map_err(ApiError::from_store)?
        {
            self.untrack(&receipt.child_session_id, receipt_id);
        }
        Ok(())
    }
}

/// The slow look, while the hub runs.
pub fn spawn_sweeper(state: AppState) {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(TICK_MS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await;
        loop {
            tick.tick().await;
            if state.receipts.is_quiet() {
                continue;
            }
            state.receipts.tick(&state).await;
        }
    });
}

/// Whether the session's machine is connected now.
async fn child_reachable(state: &AppState, session: &SessionRow) -> bool {
    crate::availability::MachineDirectory::snapshot(state)
        .await
        .availability(session)
        .state
        == SessionAvailability::READY
}

/// Whether the parent already holds the message a receipt posts.
async fn parent_has_message(
    state: &AppState,
    receipt: &SessionReceiptRow,
) -> Result<bool, ApiError> {
    Ok(state
        .store
        .find_message_by_local_id(
            &receipt.parent_session_id,
            &session_receipt_message_local_id(&receipt.id),
        )
        .await
        .map_err(ApiError::from_store)?
        .is_some())
}

/// When the child took the message a receipt answers, if it has.
async fn taken_at(state: &AppState, receipt: &SessionReceiptRow) -> Result<Option<i64>, ApiError> {
    Ok(state
        .store
        .find_message_by_local_id(&receipt.child_session_id, &receipt.task_local_id)
        .await
        .map_err(ApiError::from_store)?
        .and_then(|row| row.invoked_at))
}

/// The parent asked not to be started by receipts for now (a paused bot).
async fn held(state: &AppState, parent_session_id: &str) -> Result<bool, ApiError> {
    Ok(state
        .store
        .get_bot_by_home_chat(parent_session_id)
        .await
        .map_err(ApiError::from_store)?
        .is_some_and(|bot| bot.state == "paused"))
}

/// What the child did with the message a receipt answers, or `None` while
/// that is not settled.
async fn compute_outcome(
    state: &AppState,
    receipt: &SessionReceiptRow,
    child_reachable: bool,
) -> Result<Option<SessionReceiptOutcome>, ApiError> {
    let Some(task) = state
        .store
        .find_message_by_local_id(&receipt.child_session_id, &receipt.task_local_id)
        .await
        .map_err(ApiError::from_store)?
    else {
        // No row: waiting in the durable queue, or gone for good.
        let queued = state
            .store
            .find_queued_prompt(&receipt.child_session_id, &receipt.task_local_id)
            .await
            .map_err(ApiError::from_store)?
            .is_some();
        return Ok((!queued).then_some(SessionReceiptOutcome::Canceled));
    };
    let Some(_taken_at) = task.invoked_at else {
        // Cancelled on the way, or lost: the child will not read it.
        if matches!(task.delivery_state.as_str(), "cancelled" | "lost") {
            return Ok(Some(SessionReceiptOutcome::Canceled));
        }
        // Not read yet. Whether that is final is the caller's decision.
        return Ok(None);
    };
    // Rows are ordered by consumption, so this task's turn ends at the next
    // prompt the child took on its own; prompts consumed together with the
    // task share its turn.
    let rows = state
        .store
        .list_messages_after(&receipt.child_session_id, REPLY_LOOKBACK_ROWS, task.seq)
        .await
        .map_err(ApiError::from_store)?;
    let mut reply: Option<String> = None;
    let mut saw_later_prompt = false;
    for row in rows {
        let text = berry_store::extract_searchable_text(&row.content);
        if text.is_empty() {
            continue;
        }
        if row.role.as_deref() == Some("user") {
            if row.invoked_at.is_some() && row.invoked_at != task.invoked_at {
                saw_later_prompt = true;
            }
            continue;
        }
        if !saw_later_prompt {
            reply = Some(text);
        }
    }
    Ok(match reply {
        Some(reply) => Some(SessionReceiptOutcome::Replied { text: reply }),
        None if child_reachable => Some(SessionReceiptOutcome::NoReply),
        None => Some(SessionReceiptOutcome::Died {
            reason: "it stopped before replying".to_string(),
        }),
    })
}

/// `POST /api/v1/sessions/{childId}/receipts`: the session the caller speaks
/// for is told when the child ends the turn its message started. A session
/// token speaks for its own session only; the owner's token for any.
async fn register(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(child_id): Path<String>,
    body: Result<Json<RegisterSessionReceiptRequest>, JsonRejection>,
) -> Result<Json<RegisterSessionReceiptResponse>, ApiError> {
    let caller = crate::http::require_bot_or_human(&state, &headers).await?;
    let req = crate::http::parse_json(body)?;
    let kind = req.kind.trim().to_string();
    if kind != "turn_end" {
        return Err(ApiError::bad_request(
            "invalid_request",
            "a receipt is of kind turn_end".to_string(),
        ));
    }
    let parent_id = req.parent_session_id.trim().to_string();
    let task_local_id = req.task_local_id.trim().to_string();
    if parent_id.is_empty() || task_local_id.is_empty() {
        return Err(ApiError::bad_request(
            "invalid_request",
            "parentSessionId and taskLocalId are required".to_string(),
        ));
    }
    if let Some(own) = caller.session_id()
        && own != parent_id
    {
        return Err(ApiError::forbidden(
            "not_your_session",
            "a session registers receipts for itself".to_string(),
        ));
    }
    let child = state
        .store
        .get_session(&child_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|child| child.status != "archived" && caller.can_access_session(child))
        .ok_or_else(|| {
            ApiError::not_found("session_not_found", format!("session {child_id} not found"))
        })?;
    let parent = state
        .store
        .get_session(&parent_id)
        .await
        .map_err(ApiError::from_store)?
        .filter(|parent| caller.can_access_session(parent))
        .ok_or_else(|| {
            ApiError::not_found(
                "session_not_found",
                format!("session {parent_id} not found"),
            )
        })?;
    if parent.namespace != child.namespace {
        return Err(ApiError::not_found(
            "session_not_found",
            format!("session {child_id} not found"),
        ));
    }
    if parent.id == child.id {
        return Err(ApiError::bad_request(
            "invalid_request",
            "a session does not await a reply from itself".to_string(),
        ));
    }
    let receipt = state.receipts.register(&state, &child, req).await?;
    // The child may have finished before the receipt was made.
    state.receipts.look(&state, &receipt.id, Signal::Look).await;
    let receipt = state
        .store
        .get_session_receipt(&receipt.id)
        .await
        .map_err(ApiError::from_store)?
        .unwrap_or(receipt);
    Ok(Json(RegisterSessionReceiptResponse {
        receipt: receipt_dto(&receipt),
    }))
}

/// The receipt as the page and the tools read it.
fn receipt_dto(receipt: &SessionReceiptRow) -> SessionReceiptDto {
    SessionReceiptDto {
        id: receipt.id.clone(),
        child_session_id: receipt.child_session_id.clone(),
        parent_session_id: receipt.parent_session_id.clone(),
        task_local_id: receipt.task_local_id.clone(),
        kind: receipt.kind.clone(),
        state: receipt.state.clone(),
        created_at: receipt.created_at,
        delivered_at: receipt.delivered_at,
    }
}
