//! The hub says a turn that stays open and quiet — for a runner that has not
//! said it itself.
//!
//! A runner with the watch says a silent turn after three minutes
//! (`berry-runner`'s `turn.rs`). For every other process — a runner of an
//! earlier build, an adapter without the watch — the hub is the one to say it,
//! twice as late (`BERRY_HUB_TURN_STALL_MS`, six minutes), then every five
//! minutes, six times at most, provided the runner is still connected: a turn
//! nobody is driving is not "quietly working", and the session shows as
//! offline on its own. A permission or a question on screen means the turn
//! waits on the person: nothing is said. Both sides' lines carry the same
//! code, so each counts what the other said and a silence is never told twice
//! over. The words are `berry_protocol::turn_notices`'s; the line is kept in
//! the conversation (`in_transcript`) like the runner's own.
//!
//! (Port of the old hub's `turnNotices.sweep`, 2026-12-29.)

use std::time::Duration;

use berry_protocol::turn_notices::{
    QUEUED_CODE, QUEUED_MAX_NOTICES, STALL_CODE, STALL_MAX_NOTICES, STALL_REPEAT, agent_label,
    queued_due, queued_notice, stall_due, stall_notice,
};
use berry_protocol::{BerryEventPayload, Channel};
use std::collections::HashMap;

use crate::state::{ActiveTurn, AppState};

/// How often the hub looks at the turns that are open.
const TICK: Duration = Duration::from_secs(15);

/// Look every [`TICK`] and say the turns that stay open and quiet; nothing
/// when `BERRY_HUB_TURN_STALL_MS` is `0`.
pub fn spawn(state: AppState) {
    if state.config.hub_turn_stall_ms == 0 {
        return;
    }
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(TICK).await;
            let now = crate::state::now_ms();
            let said = sweep(&state, now).await;
            if said > 0 {
                tracing::info!(count = said, "said of turns that stay open and quiet");
            }
        }
    });
}

/// What one open turn looks like to the hub's watch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quiet<'a> {
    /// `turn.started` was seen; a prompt still on its way is not a silent turn.
    pub started: bool,
    /// A permission or a question of the session awaits the person.
    pub waiting_on_person: bool,
    /// When the turn began.
    pub turn_started_at_ms: i64,
    /// The session's newest event, if any.
    pub last_event_at_ms: Option<i64>,
    /// What the turn is called, for the log.
    pub turn_id: &'a str,
}

/// Whether the hub speaks of this turn now — and how long it has heard
/// nothing — under a first notice after `first_ms` and a repeat every
/// `repeat_ms`, given what was said already: `said` lines, the last at
/// `last_said_at_ms`. The rule is [`stall_due`]'s, shared with the runner;
/// this only reads the turn's clock.
pub fn due(
    now_ms: i64,
    turn: &Quiet<'_>,
    said: usize,
    last_said_at_ms: Option<i64>,
    first_ms: u64,
    repeat_ms: u64,
) -> Option<u64> {
    if !turn.started {
        return None;
    }
    let activity = turn
        .last_event_at_ms
        .unwrap_or(turn.turn_started_at_ms)
        .max(turn.turn_started_at_ms);
    let silent = now_ms.saturating_sub(activity);
    if silent < 0 {
        return None;
    }
    let since_line = last_said_at_ms.map(|at| now_ms.saturating_sub(at).max(0) as u64);
    stall_due(
        silent as u64,
        since_line,
        said,
        turn.waiting_on_person,
        Duration::from_millis(first_ms),
        Duration::from_millis(repeat_ms),
    )
}

/// How long one open turn has shown nothing for, and whether it gave its
/// answer already — what a rule that acts on a silent turn reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Silence {
    /// Since the agent's last word that was visible progress — the same
    /// clock the hub's own line reads (`last_visible_progress`, D7): a
    /// thinking-only loop or a usage tick is not progress.
    pub silent_ms: u64,
    /// The turn produced its `usage.round_summary`: it answered, and is open
    /// all the same.
    pub answered: bool,
}

/// [`Silence`] of one turn of a connected runner — `None` when it is not one
/// to call silent: not started (a prompt still on its way), or waiting on the
/// person (a permission, a question).
///
/// The clock is the hub's visible-progress one, kept in memory. A hub that
/// started again since the turn's last word has none for it: then the turn's
/// last event that was not a line about its silence is read from the record
/// instead — under-reporting a silence (a thinking loop reads as progress)
/// rather than calling a turn at work silent, since what reads this decides
/// whether to cut a turn.
pub async fn silence(
    state: &AppState,
    session_id: &str,
    turn: &ActiveTurn,
    now_ms: i64,
) -> Option<Silence> {
    if !turn.started {
        return None;
    }
    let turn_id = turn.turn_id.as_deref()?;
    if !crate::queue::pending_requests(state, session_id)
        .await
        .is_empty()
    {
        return None;
    }
    let (last_at, answered_at) = state.store.turn_activity(session_id, turn_id).await.ok()?;
    let activity = state
        .last_visible_progress_at(session_id)
        .or(last_at)
        .unwrap_or(turn.started_at_ms)
        .max(turn.started_at_ms);
    Some(Silence {
        silent_ms: now_ms.saturating_sub(activity).max(0) as u64,
        answered: answered_at.is_some(),
    })
}

/// One look: for every turn a connected runner holds open, say it if it has
/// been quiet long enough and nobody has said so. Returns how many were said.
pub async fn sweep(state: &AppState, now_ms: i64) -> usize {
    let first_ms = state.config.hub_turn_stall_ms;
    if first_ms == 0 {
        return 0;
    }
    let open: Vec<(String, ActiveTurn)> = state
        .active_turns
        .read()
        .await
        .iter()
        .map(|(session_id, turn)| (session_id.clone(), turn.clone()))
        .collect();
    // The rows of record, read once: the map may lag a turn's end by a moment.
    let Ok(rows) = state.store.list_sessions_with_active_turn().await else {
        return 0;
    };
    let live: HashMap<String, String> = rows
        .into_iter()
        .map(|row| (row.session_id, row.active_turn_id))
        .collect();
    let mut said = 0;
    for (session_id, turn) in open {
        if live
            .get(&session_id)
            .is_some_and(|id| Some(id.as_str()) == turn.turn_id.as_deref())
            && say_if_quiet(state, &session_id, &turn, now_ms, first_ms).await
        {
            said += 1;
        }
    }
    said
}

async fn say_if_quiet(
    state: &AppState,
    session_id: &str,
    turn: &ActiveTurn,
    now_ms: i64,
    first_ms: u64,
) -> bool {
    let Some(turn_id) = turn.turn_id.as_deref() else {
        return false;
    };
    let Ok(Some(session)) = state.store.get_session(session_id).await else {
        return false;
    };
    let agent = agent_label(session.agent.as_deref().unwrap_or_default());
    if !turn.started {
        let (said, last_said_at_ms) = state
            .store
            .turn_notice_count(session_id, turn_id, QUEUED_CODE)
            .await
            .unwrap_or((0, None));
        let waited_ms = queued_wait_ms(turn.waiting_since_ms, now_ms);
        let since_line_ms = last_said_at_ms.map(|at| now_ms.saturating_sub(at).max(0) as u64);
        let Some(waited_ms) = queued_due(waited_ms, since_line_ms, said) else {
            return false;
        };
        let last = said + 1 >= QUEUED_MAX_NOTICES;
        let notice_text = queued_notice(&agent, waited_ms, last);
        let mut event = crate::queue::build_hub_event(
            session_id,
            "notice",
            &format!("turn-queued:{turn_id}:{}", said + 1),
            BerryEventPayload::Notice {
                severity: Some("warning".into()),
                title: None,
                description: None,
                message: Some(notice_text),
                code: Some(QUEUED_CODE.into()),
                source: Some("hub".into()),
                data: None,
                in_transcript: Some(true),
            },
        );
        event.turn_id = Some(turn_id.to_string());
        event.channel = Channel::Transcript;
        match crate::queue::append_hub_turn_event(state, session_id, event).await {
            Ok(Some(_)) => {
                tracing::info!(
                    session_id,
                    turn_id,
                    waited_ms,
                    line = said + 1,
                    "a prompt is still waiting for a machine turn slot"
                );
                return true;
            }
            Ok(None) => return false,
            Err(err) => {
                tracing::warn!(session_id, turn_id, error = %err, "could not say a queued prompt");
                return false;
            }
        }
    }
    let (said, last_said_at_ms) = state
        .store
        .turn_notice_count(session_id, turn_id, STALL_CODE)
        .await
        .unwrap_or((0, None));
    let waiting_on_person = !crate::queue::pending_requests(state, session_id)
        .await
        .is_empty();
    // D7 (S-06 / A-04): measure silence from last *visible* turn progress
    // (never reset by thinking-only deltas or usage ticks), falling back to
    // `turn.started_at_ms` so thinking loops cannot mask a stalled turn.
    // That clock is the hub's memory: a hub that started again since the
    // turn's last word has none for it, and a turn at work would be called
    // silent from its start. So `None` reads the turn's last event that is
    // not a line about its silence from the record instead (as `silence`
    // does), and only a turn with no such event falls back to its start.
    let from_record = if state.last_visible_progress_at(session_id).is_none() {
        state
            .store
            .turn_activity(session_id, turn_id)
            .await
            .ok()
            .and_then(|(last_at, _)| last_at)
    } else {
        None
    };
    let quiet = Quiet {
        started: turn.started,
        waiting_on_person,
        turn_started_at_ms: turn.started_at_ms,
        last_event_at_ms: state.last_visible_progress_at(session_id).or(from_record),
        turn_id,
    };
    let Some(silent_ms) = due(
        now_ms,
        &quiet,
        said,
        last_said_at_ms,
        first_ms,
        STALL_REPEAT.as_millis() as u64,
    ) else {
        return false;
    };
    let last = said + 1 >= STALL_MAX_NOTICES;
    let notice_text = stall_notice(&agent, silent_ms, last);
    let mut event = crate::queue::build_hub_event(
        session_id,
        "notice",
        &format!("turn-stalled:{turn_id}:{}", said + 1),
        BerryEventPayload::Notice {
            severity: Some("warning".into()),
            title: None,
            description: None,
            message: Some(notice_text.clone()),
            code: Some(STALL_CODE.into()),
            source: Some("hub".into()),
            data: None,
            in_transcript: Some(true),
        },
    );
    event.turn_id = Some(turn_id.to_string());
    event.channel = Channel::Transcript;
    match crate::queue::append_hub_turn_event(state, session_id, event).await {
        Ok(Some(_)) => {
            tracing::info!(
                session_id,
                turn_id,
                silent_ms,
                line = said + 1,
                "a turn is still open and quiet; the hub says so"
            );
            // The notice planner owns outbound delivery for `turn.stalled`
            // and enqueues it in the durable notice outbox (W0-01).
            true
        }
        Ok(None) => false,
        Err(err) => {
            tracing::warn!(session_id, turn_id, error = %err, "could not say a quiet turn");
            false
        }
    }
}

/// How long a queued prompt has waited: from its hand-off clock, never from
/// `started_at_ms` (which stays 0 until `turn.started`). A placeholder with
/// no recorded hand-off time starts its clock now, never at the epoch.
fn queued_wait_ms(waiting_since_ms: i64, now_ms: i64) -> u64 {
    let waiting_since_ms = if waiting_since_ms > 0 && waiting_since_ms <= now_ms {
        waiting_since_ms
    } else {
        now_ms
    };
    now_ms.saturating_sub(waiting_since_ms).max(0) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quiet(
        started: bool,
        waiting: bool,
        started_at: i64,
        last_event: Option<i64>,
    ) -> Quiet<'static> {
        Quiet {
            started,
            waiting_on_person: waiting,
            turn_started_at_ms: started_at,
            last_event_at_ms: last_event,
            turn_id: "turn_1",
        }
    }

    #[test]
    fn queued_wait_counts_from_handoff_not_from_start_or_epoch() {
        let clock = 1_000_000;
        assert_eq!(queued_wait_ms(clock - 20_000, clock), 20_000);
        // Unstarted placeholder with no hand-off recorded: clock starts now.
        assert_eq!(queued_wait_ms(0, clock), 0);
        // A future hand-off clock cannot go negative.
        assert_eq!(queued_wait_ms(clock + 5_000, clock), 0);
    }

    #[test]
    fn the_first_line_waits_twice_a_runners_three_minutes_and_counts_from_what_came_last() {
        let start = 1_000_000;
        // Not yet started, or on its way: never.
        assert_eq!(
            due(
                start + 10 * 60_000,
                &quiet(false, false, start, None),
                0,
                None,
                360_000,
                300_000
            ),
            None
        );
        // Five minutes: a runner that speaks has not been waited out yet.
        assert_eq!(
            due(
                start + 5 * 60_000,
                &quiet(true, false, start, None),
                0,
                None,
                360_000,
                300_000
            ),
            None
        );
        // Six: said, with the silence so far.
        assert_eq!(
            due(
                start + 6 * 60_000,
                &quiet(true, false, start, None),
                0,
                None,
                360_000,
                300_000
            ),
            Some(360_000)
        );
        // An event moved the clock: counted from it.
        assert_eq!(
            due(
                start + 7 * 60_000,
                &quiet(true, false, start, Some(start + 2 * 60_000)),
                0,
                None,
                360_000,
                300_000
            ),
            None
        );
        assert_eq!(
            due(
                start + 8 * 60_000,
                &quiet(true, false, start, Some(start + 2 * 60_000)),
                0,
                None,
                360_000,
                300_000
            ),
            Some(360_000)
        );
    }

    #[test]
    fn a_person_reading_is_not_a_silent_agent_and_a_silence_is_told_six_times_at_most() {
        let start = 0;
        let at = 6 * 60_000;
        assert_eq!(
            due(
                at,
                &quiet(true, true, start, None),
                0,
                None,
                360_000,
                300_000
            ),
            None
        );
        // Said once (by the runner at three minutes): the hub waits a repeat
        // from that line, not a first from the turn's start.
        assert_eq!(
            due(
                at,
                &quiet(true, false, start, None),
                1,
                Some(start + 3 * 60_000),
                360_000,
                300_000
            ),
            None
        );
        assert_eq!(
            due(
                at + 2 * 60_000,
                &quiet(true, false, start, None),
                1,
                Some(start + 3 * 60_000),
                360_000,
                300_000
            ),
            Some(8 * 60_000)
        );
        // Whatever came last counts: an event after the line restarts the wait.
        assert_eq!(
            due(
                at + 2 * 60_000,
                &quiet(true, false, start, Some(start + 5 * 60_000)),
                1,
                Some(start + 3 * 60_000),
                360_000,
                300_000
            ),
            None
        );
        assert_eq!(
            due(
                at + 9 * 60_000,
                &quiet(true, false, start, None),
                6,
                Some(at + 8 * 60_000),
                360_000,
                300_000
            ),
            None
        );
        // A repeat is a repeat, as configured: five minutes after the last line.
        assert_eq!(
            due(
                start + 14 * 60_000,
                &quiet(true, false, start, None),
                1,
                Some(start + 10 * 60_000),
                360_000,
                300_000
            ),
            None
        );
        assert_eq!(
            due(
                start + 15 * 60_000,
                &quiet(true, false, start, None),
                1,
                Some(start + 10 * 60_000),
                360_000,
                300_000
            ),
            Some(15 * 60_000)
        );
    }
}
