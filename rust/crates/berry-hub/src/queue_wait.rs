//! `prompt.wait_changed` producer (Berry 2.1 `2.1-W1-06` / `PR-P1`).
//!
//! The full legacy `shared/src/queuedWait.ts` contract: the hub states why a
//! queued prompt is still waiting (`agent_turn` | `awaiting_user` |
//! `agent_starting` | `agent_offline` | `session_archived` | `dispatching`)
//! together with `since` (when the oldest queued prompt arrived), the holding
//! turn's `turnStartedAt` / `lastProgressAt`, and `attempts` (how many times
//! the hub handed a prompt over again because no agent took it). Nothing is
//! inferred from how long the prompt has waited (G3).
//!
//! One producer: [`sync_prompt_wait_state`], recomputed from explicit state
//! (queue rows, session lifecycle, runner availability, active-turn axis,
//! pending permission/question requests, redelivery counter) and emitted
//! only when the wait changes. The persisted `session_state.waiting`
//! projection is the previous value to compare against (the event log stays
//! the only truth, G1); callers on the event-ingest hot path spawn it off
//! the read loop (G4).

use std::collections::HashSet;

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, PromptWaitReason};

use crate::availability::MachineDirectory;
use crate::error::ApiError;
use crate::queue::active_turn;
use crate::state::{AppState, broadcast_event, now_ms};

/// Whether an event can change a session's prompt wait (turn boundary,
/// permission/question state). Used by the runner-event ingest path to pick
/// the sessions to recompute off the hot path.
pub(crate) fn wait_affected_by(payload: &BerryEventPayload) -> bool {
    matches!(
        payload,
        BerryEventPayload::TurnStarted { .. }
            | BerryEventPayload::TurnEnded { .. }
            | BerryEventPayload::PermissionRequested { .. }
            | BerryEventPayload::PermissionResolved { .. }
            | BerryEventPayload::PermissionCancelled { .. }
            | BerryEventPayload::QuestionRequested { .. }
            | BerryEventPayload::QuestionResolved { .. }
            | BerryEventPayload::QuestionCancelled { .. }
    )
}

/// The wait of one session's queue, derived from facts (legacy `readPromptWait`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PromptWait {
    pub reason: PromptWaitReason,
    pub since: i64,
    pub turn_started_at: Option<i64>,
    pub last_progress_at: Option<i64>,
    pub attempts: Option<u32>,
    pub machine_busy: Option<u32>,
    pub machine_capacity: Option<u32>,
}

/// What the hub sees of a session, as far as its waiting prompt is concerned
/// (legacy `PromptWaitFacts`).
#[derive(Debug, Clone)]
pub(crate) struct PromptWaitFacts {
    /// Prompts in the queue the agent has not taken yet.
    pub queued_count: usize,
    /// When the oldest of them arrived.
    pub oldest_queued_at: Option<i64>,
    /// The session's runner/agent can take work right now.
    pub active: bool,
    /// `metadata.lifecycleState` (`resuming` / `archived`), when known.
    pub lifecycle_state: Option<String>,
    /// The session already holds an active turn (or a brief hand-off
    /// placeholder): its queued prompts wait behind that turn.
    pub session_turn_held: bool,
    /// When that turn actually started; `None` while it is still a hand-off
    /// placeholder (dispatch time is not a start time).
    pub turn_started_at: Option<i64>,
    pub last_progress_at: Option<i64>,
    /// A permission or a question is waiting for the person.
    pub awaiting_user: bool,
    /// Times the hub handed a prompt over again because no agent took it.
    pub attempts: u32,
    /// Slots in use and offered on the session's machine, when the online
    /// runner advertised a capacity.
    pub machine_busy: Option<u32>,
    pub machine_capacity: Option<u32>,
}

/// The wait of a session's queue from its facts; `None` when nothing waits.
///
/// A process that is not there outranks a turn left open by it; an archived
/// session is apart unless it is being resumed; the agent's own turn is
/// held by a pending request or at work; what remains is a prompt handed to
/// a present, idle process (`dispatching`).
pub(crate) fn read_prompt_wait(facts: &PromptWaitFacts) -> Option<PromptWait> {
    if facts.queued_count == 0 {
        return None;
    }
    let since = facts.oldest_queued_at.unwrap_or(0);
    let no_machine = |reason, turn_started_at, last_progress_at, attempts| PromptWait {
        reason,
        since,
        turn_started_at,
        last_progress_at,
        attempts,
        machine_busy: None,
        machine_capacity: None,
    };
    if !facts.active {
        let reason = match facts.lifecycle_state.as_deref() {
            Some("resuming") => PromptWaitReason::AgentStarting,
            Some("archived") => PromptWaitReason::SessionArchived,
            _ => PromptWaitReason::AgentOffline,
        };
        return Some(no_machine(reason, None, None, None));
    }
    if facts.session_turn_held {
        return Some(no_machine(
            if facts.awaiting_user {
                PromptWaitReason::AwaitingUser
            } else {
                PromptWaitReason::AgentTurn
            },
            facts.turn_started_at,
            facts.last_progress_at,
            None,
        ));
    }
    // The session is idle and there is no active turn to wait behind. When
    // the machine's turn slots are all occupied by other sessions, say that
    // — and how many of how many — instead of calling the prompt 'being
    // handed to the agent' for minutes.
    if let (Some(busy), Some(capacity)) = (facts.machine_busy, facts.machine_capacity)
        && busy >= capacity
    {
        return Some(PromptWait {
            reason: PromptWaitReason::MachineCapacity,
            since,
            turn_started_at: None,
            last_progress_at: None,
            attempts: None,
            machine_busy: Some(busy),
            machine_capacity: Some(capacity),
        });
    }
    Some(no_machine(
        PromptWaitReason::Dispatching,
        None,
        None,
        (facts.attempts > 0).then_some(facts.attempts),
    ))
}

/// Whether the persisted wait entry already says exactly this wait.
fn wait_matches_previous(prev: &berry_store::WaitEntry, computed: &PromptWait) -> bool {
    prev.waiting
        && prev.reason == Some(computed.reason)
        && prev.since == Some(computed.since)
        && prev.turn_started_at == computed.turn_started_at
        && prev.last_progress_at == computed.last_progress_at
        && prev.attempts == computed.attempts
        && prev.machine_busy == computed.machine_busy
        && prev.machine_capacity == computed.machine_capacity
}

/// Recompute the session's prompt-wait state and emit `prompt.wait_changed`
/// when the full wait differs from the persisted projection.
pub(crate) async fn sync_prompt_wait_state(state: &AppState, session_id: &str) {
    // Stripe lock: two concurrent recomputes of the same session would both
    // read the same previous value and append duplicate events.
    let _stripe = state.prompt_wait_stripe(session_id).lock().await;

    let rows = match state.store.list_queued_prompts(session_id).await {
        Ok(rows) => rows,
        Err(err) => {
            tracing::warn!(error = %err, session_id, "prompt wait: queue lookup failed");
            return;
        }
    };
    let projection = state
        .store
        .get_session_state(session_id)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let prev = projection.waiting.clone();

    let computed = if rows.is_empty() {
        None
    } else {
        match compute_prompt_wait(state, session_id, &rows, &projection).await {
            Ok(wait) => wait,
            Err(err) => {
                tracing::warn!(error = %err, session_id, "prompt wait: facts lookup failed");
                return;
            }
        }
    };

    let unchanged = match (&prev, &computed) {
        (Some(prev), Some(computed)) => wait_matches_previous(prev, computed),
        (None, None) => true,
        (Some(prev), None) => !prev.waiting && prev.reason.is_none(),
        (None, Some(_)) => false,
    };
    if unchanged {
        state.note_prompt_wait_session(session_id, computed.is_some());
        return;
    }

    let payload = match &computed {
        Some(wait) => BerryEventPayload::PromptWaitChanged {
            session_id: Some(session_id.to_string()),
            waiting: Some(true),
            reason: Some(wait.reason),
            since: Some(wait.since),
            turn_started_at: wait.turn_started_at,
            last_progress_at: wait.last_progress_at,
            attempts: wait.attempts,
            machine_busy: wait.machine_busy,
            machine_capacity: wait.machine_capacity,
        },
        None => BerryEventPayload::PromptWaitChanged {
            session_id: Some(session_id.to_string()),
            waiting: Some(false),
            reason: None,
            since: None,
            turn_started_at: None,
            last_progress_at: None,
            attempts: None,
            machine_busy: None,
            machine_capacity: None,
        },
    };
    // Canonical hub-event envelope (every hub-emitted event): `evt_*` id,
    // `origin: live`, `source.kind: hub`.
    let mut ev = BerryEvent::new(
        state.gen_id("evt"),
        session_id.to_string(),
        Channel::Control,
        payload,
    );
    ev.timestamp = now_ms();
    ev.origin = Some(berry_protocol::Origin::Live);
    ev.source = berry_protocol::EventSource {
        kind: berry_protocol::SourceKind::Hub,
        ..Default::default()
    };
    match state.store.append_event(session_id, ev).await {
        Ok(appended) => {
            if !appended.deduplicated {
                broadcast_event(state, session_id, &appended.event).await;
            }
            state.note_prompt_wait_session(session_id, computed.is_some());
        }
        Err(err) => {
            tracing::warn!(error = %err, session_id, "failed to append prompt.wait_changed");
        }
    }
}

/// Derive one session's wait from the facts the hub can see right now.
async fn compute_prompt_wait(
    state: &AppState,
    session_id: &str,
    rows: &[berry_store::QueuedPromptRow],
    projection: &berry_store::SessionStateProjection,
) -> Result<Option<PromptWait>, ApiError> {
    let Some(session) = state
        .store
        .get_session(session_id)
        .await
        .map_err(ApiError::from_store)?
    else {
        return Ok(None);
    };
    let availability = MachineDirectory::snapshot(state)
        .await
        .availability(&session);
    let mut active = availability.is_ready();
    let mut lifecycle_state = session
        .metadata
        .as_ref()
        .and_then(|meta| meta.get("lifecycleState"))
        .and_then(|value| value.as_str())
        .map(str::to_string);
    if session.status == "archived" && lifecycle_state.is_none() {
        lifecycle_state = Some("archived".to_string());
    }
    if active {
        let conn_id = match session
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            Some(machine_id) => state
                .runners
                .read()
                .await
                .get(machine_id)
                .map(|handle| handle.conn_id),
            None => None,
        };
        let replaying_spool = conn_id.is_some_and(|conn_id| state.is_replaying_spool(conn_id));
        let draining = session
            .machine_id
            .as_deref()
            .is_some_and(|machine_id| state.is_machine_draining(machine_id));
        // A runner that is back but still replaying its offline spool (or
        // draining for an upgrade) has not taken work yet: the agent is
        // starting. It is not offline; nothing was lost.
        if replaying_spool || draining {
            active = false;
            lifecycle_state = Some("resuming".to_string());
        }
    }
    let turn = active_turn(state, session_id).await;
    let ledger_job = if turn.is_none() {
        crate::turn_ledger::in_flight_job_for_session(state, session_id).await
    } else {
        None
    };
    let ledger_started_at = ledger_job
        .as_ref()
        .and_then(|job| job.started_at_ms())
        .filter(|started| *started > 0);
    let session_turn_held = active && (turn.is_some() || ledger_job.is_some());
    let turn_started =
        active && (turn.as_ref().is_some_and(|turn| turn.started) || ledger_started_at.is_some());
    let turn_started_at = if turn_started {
        turn.as_ref()
            .map(|turn| turn.started_at_ms)
            .filter(|started| *started > 0)
            .or(ledger_started_at)
    } else {
        None
    };
    let last_progress_at = if turn_started {
        state.last_visible_progress_at(session_id)
    } else {
        None
    };
    let awaiting_user =
        !projection.pending_permissions.is_empty() || !projection.questions.is_empty();
    // Only an idle session's wait depends on the machine's free slots; a
    // prompt behind the session's own turn waits for that turn, not for a
    // slot. An old/unlimited runner has no capacity to report.
    let (machine_busy, machine_capacity) = if active && !session_turn_held {
        match session
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            Some(machine_id) => crate::machine_admission::capacity_snapshot(state, machine_id)
                .await
                .map(|(busy, capacity)| (Some(busy), Some(capacity)))
                .unwrap_or((None, None)),
            None => (None, None),
        }
    } else {
        (None, None)
    };
    let facts = PromptWaitFacts {
        queued_count: rows.len(),
        oldest_queued_at: rows.iter().map(|row| row.enqueued_at).min(),
        active,
        lifecycle_state,
        session_turn_held,
        turn_started_at,
        last_progress_at,
        awaiting_user,
        attempts: state.prompt_redelivery_attempts(session_id),
        machine_busy,
        machine_capacity,
    };
    Ok(read_prompt_wait(&facts))
}

/// Recompute a set of sessions (deduplicated), one after the other.
pub(crate) async fn sync_prompt_wait_sessions(
    state: &AppState,
    session_ids: impl IntoIterator<Item = String>,
) {
    let mut seen = HashSet::new();
    for session_id in session_ids {
        if seen.insert(session_id.clone()) {
            sync_prompt_wait_state(state, &session_id).await;
        }
    }
}

/// Recompute the wait of every session that has queued prompts or was last
/// announced as waiting (the periodic sweep that clears stale waits).
pub(crate) async fn sweep_prompt_wait_states(state: &AppState) {
    let mut sessions: HashSet<String> = state.prompt_wait_session_ids().into_iter().collect();
    if let Ok(queued) = state.store.sessions_with_queued_prompts().await {
        sessions.extend(queued);
    }
    sync_prompt_wait_sessions(state, sessions).await;
}

/// Recompute every session of a machine that has queued prompts (runner
/// connected / went away: the wait turns between offline, starting and
/// dispatching).
pub(crate) async fn sync_prompt_wait_for_machine(state: &AppState, machine_id: &str) {
    let Ok(sessions) = state.store.sessions_with_queued_prompts().await else {
        return;
    };
    for session_id in sessions {
        let Ok(Some(session)) = state.store.get_session(&session_id).await else {
            continue;
        };
        if session.machine_id.as_deref() == Some(machine_id) {
            sync_prompt_wait_state(state, &session_id).await;
        }
    }
}

/// Spawn the recompute off the caller's path (event ingest hot path, G4).
pub(crate) fn spawn_prompt_wait_sync(
    state: &AppState,
    session_ids: impl IntoIterator<Item = String> + Send + 'static,
) {
    let ids: Vec<String> = session_ids.into_iter().collect();
    if ids.is_empty() {
        return;
    }
    let state = state.clone();
    tokio::spawn(async move {
        sync_prompt_wait_sessions(&state, ids).await;
    });
}

/// Spawn a machine-wide recompute off the caller's path (runner hello /
/// disconnect / spool-drained).
pub(crate) fn spawn_prompt_wait_sync_for_machine(state: &AppState, machine_id: String) {
    let state = state.clone();
    tokio::spawn(async move {
        sync_prompt_wait_for_machine(&state, &machine_id).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts(queued: usize, active: bool, turn_held: bool) -> PromptWaitFacts {
        PromptWaitFacts {
            queued_count: queued,
            oldest_queued_at: Some(1_000),
            active,
            lifecycle_state: None,
            session_turn_held: turn_held,
            turn_started_at: turn_held.then_some(1_100),
            last_progress_at: turn_held.then_some(1_200),
            awaiting_user: false,
            attempts: 0,
            machine_busy: None,
            machine_capacity: None,
        }
    }

    #[test]
    fn nothing_queued_means_no_wait() {
        assert_eq!(read_prompt_wait(&facts(0, true, false)), None);
    }

    #[test]
    fn full_machine_names_the_slot_wait_and_frees_to_dispatching() {
        let mut f = facts(1, true, false);
        f.machine_busy = Some(8);
        f.machine_capacity = Some(8);
        let wait = read_prompt_wait(&f).unwrap();
        assert_eq!(wait.reason, PromptWaitReason::MachineCapacity);
        assert_eq!(wait.machine_busy, Some(8));
        assert_eq!(wait.machine_capacity, Some(8));

        f.machine_busy = Some(7);
        let wait = read_prompt_wait(&f).unwrap();
        assert_eq!(wait.reason, PromptWaitReason::Dispatching);
        assert_eq!(wait.machine_busy, None);
    }

    #[test]
    fn a_handoff_placeholder_holds_the_session_queue_without_a_start_clock() {
        let mut f = facts(1, true, true);
        f.turn_started_at = None;
        f.last_progress_at = None;
        let wait = read_prompt_wait(&f).unwrap();
        assert_eq!(wait.reason, PromptWaitReason::AgentTurn);
        assert_eq!(wait.turn_started_at, None);
    }

    #[test]
    fn offline_outranks_a_turn_and_states_why() {
        let mut f = facts(2, false, true);
        assert_eq!(
            read_prompt_wait(&f).unwrap().reason,
            PromptWaitReason::AgentOffline
        );
        f.lifecycle_state = Some("archived".into());
        assert_eq!(
            read_prompt_wait(&f).unwrap().reason,
            PromptWaitReason::SessionArchived
        );
        f.lifecycle_state = Some("resuming".into());
        assert_eq!(
            read_prompt_wait(&f).unwrap().reason,
            PromptWaitReason::AgentStarting
        );
    }

    #[test]
    fn a_working_turn_reports_its_clock_and_a_pending_request_names_the_user() {
        let f = facts(1, true, true);
        let wait = read_prompt_wait(&f).unwrap();
        assert_eq!(wait.reason, PromptWaitReason::AgentTurn);
        assert_eq!(wait.since, 1_000);
        assert_eq!(wait.turn_started_at, Some(1_100));
        assert_eq!(wait.last_progress_at, Some(1_200));
        assert_eq!(wait.attempts, None);

        let mut awaiting = f.clone();
        awaiting.awaiting_user = true;
        assert_eq!(
            read_prompt_wait(&awaiting).unwrap().reason,
            PromptWaitReason::AwaitingUser
        );
    }

    #[test]
    fn an_idle_present_agent_is_dispatching_with_attempts_only_when_retried() {
        let wait = read_prompt_wait(&facts(1, true, false)).unwrap();
        assert_eq!(wait.reason, PromptWaitReason::Dispatching);
        assert_eq!(wait.attempts, None);

        let mut retried = facts(1, true, false);
        retried.attempts = 2;
        let wait = read_prompt_wait(&retried).unwrap();
        assert_eq!(wait.reason, PromptWaitReason::Dispatching);
        assert_eq!(wait.attempts, Some(2));
    }

    #[test]
    fn a_changed_clock_is_a_changed_wait() {
        let prev = berry_store::WaitEntry {
            waiting: true,
            reason: Some(PromptWaitReason::AgentTurn),
            since: Some(1_000),
            turn_started_at: Some(1_100),
            last_progress_at: Some(1_200),
            attempts: None,
            ..Default::default()
        };
        let same = read_prompt_wait(&facts(1, true, true)).unwrap();
        assert!(wait_matches_previous(&prev, &same));
        let mut progressed = facts(1, true, true);
        progressed.last_progress_at = Some(1_300);
        let later = read_prompt_wait(&progressed).unwrap();
        assert!(!wait_matches_previous(&prev, &later));
    }
}
