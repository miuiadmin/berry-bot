//! What a turn that stays open and quiet is told by, in words the runner and
//! the hub share.
//!
//! An open turn is not a sign of life. A turn may sit for an hour on a model
//! call that never left the machine — the prompt taken, the process
//! answering, the hub with no error to show — and the person looking at a
//! spinning stop button cannot tell a slow model from a dead connection. So a
//! turn that stays open and hears nothing from the agent is said to be silent,
//! as a line kept in the conversation (a `notice` with `inTranscript: true`).
//!
//! Who says it: the runner, first — it sees every event of its turn — three
//! minutes in, then every five, six times at most ([`STALL_FIRST`]). The hub
//! says it for a runner that has not (older code, an adapter without the
//! watch): twice as late, so a runner that speaks has done so by then. Both
//! count the other's lines: the same silence is never said twice over.
//!
//! It says the state of things and decides nothing: no resend, no stop, no
//! change to the turn. (Port of the old cli `TurnStallWatch` and hub
//! `turnNotices`, 2026-12-29.)

use std::time::Duration;

/// How long a turn that is still open may hear nothing from the agent before
/// the runner says so. Past any ordinary step, short of the time after which a
/// person starts sending the message again.
pub const STALL_FIRST: Duration = Duration::from_secs(180);
/// How often the silence is said again while it goes on.
pub const STALL_REPEAT: Duration = Duration::from_secs(300);
/// How many times the silence of one turn is spoken of, by both sides
/// together; the last notice says that it is the last. A turn left open for
/// hours must not fill the chat.
pub const STALL_MAX_NOTICES: usize = 6;
/// How often a watch looks again while the agent is waiting on the person.
pub const STALL_RECHECK: Duration = Duration::from_secs(15);

/// The `code` of the notice that says a turn is still open and silent.
pub const STALL_CODE: &str = "turn.stalled";

/// The `code` of the notice that says a prompt reached the machine but is
/// still waiting for a free execution slot (the runner's concurrency limit).
pub const QUEUED_CODE: &str = "turn.queued";
/// How long a prompt may wait for a slot before the hub says so.
pub const QUEUED_FIRST: Duration = Duration::from_secs(20);
/// How often the queued notice repeats while it still waits.
pub const QUEUED_REPEAT: Duration = Duration::from_secs(300);
/// How many queued notices one turn gets at most.
pub const QUEUED_MAX_NOTICES: usize = 3;

/// Whether a prompt that has not started yet has waited long enough for a
/// queued notice, and how long it waited. Same arithmetic as `stall_due`,
/// but capped separately so a long queue does not fill the chat.
pub fn queued_due(waited_ms: u64, since_line_ms: Option<u64>, said: usize) -> Option<u64> {
    if said >= QUEUED_MAX_NOTICES {
        return None;
    }
    let due = if said == 0 {
        waited_ms >= QUEUED_FIRST.as_millis() as u64
    } else {
        since_line_ms
            .map(|since| since.min(waited_ms))
            .is_some_and(|waited| waited >= QUEUED_REPEAT.as_millis() as u64)
    };
    due.then_some(waited_ms)
}

/// What a prompt still waiting for a free execution slot is told.
pub fn queued_notice(agent: &str, waited_ms: u64, last: bool) -> String {
    let minutes = ((waited_ms + 30_000) / 60_000).max(1);
    let wait = if waited_ms < 60_000 {
        format!(
            "{} second{}",
            waited_ms / 1000,
            if waited_ms / 1000 == 1 { "" } else { "s" }
        )
    } else {
        format!("{minutes} minute{}", if minutes == 1 { "" } else { "s" })
    };
    format!(
        "{agent} prompt reached the machine but is waiting for a free turn slot because other turns are still running. \
         It will start on its own as soon as one finishes. Waiting for {wait}.{last}",
        last = if last {
            " No need to resend; this is the last reminder."
        } else {
            ""
        }
    )
}

/// The silence worth a line after `said` lines of this turn: the first
/// line's threshold, then a repeat's worth. A watch arms its clock with it.
pub fn stall_wait(said: usize, first: Duration, repeat: Duration) -> Duration {
    if said == 0 { first } else { repeat }
}

/// Whether a silence is worth a line now, and how long it has lasted — the
/// one rule both watches go by.
///
/// `silent_ms` is counted from whatever the agent did last (the turn's start
/// or an event of it); `since_line_ms` from the last line said of this
/// silence, by whichever side, if any. The first line waits for `first`; a
/// repeat waits a repeat's worth from whatever came last — the line before,
/// or an event after it. A turn waiting on the person is never silent,
/// however long; one silence is told [`STALL_MAX_NOTICES`] times at most.
pub fn stall_due(
    silent_ms: u64,
    since_line_ms: Option<u64>,
    said: usize,
    waiting_on_person: bool,
    first: Duration,
    repeat: Duration,
) -> Option<u64> {
    if waiting_on_person || said >= STALL_MAX_NOTICES {
        return None;
    }
    let waited = if said == 0 {
        silent_ms >= first.as_millis() as u64
    } else {
        since_line_ms
            .map(|since| since.min(silent_ms))
            .is_some_and(|waited| waited >= repeat.as_millis() as u64)
    };
    waited.then_some(silent_ms)
}

/// The agent's own name, as the rest of the system says it (the old
/// `getFlavorLabel`); an agent it does not know is named as the hub names it.
pub fn agent_label(agent: &str) -> String {
    match agent {
        "agy" => "Antigravity",
        "claude" => "Claude",
        "codex" => "Codex",
        "dsh" => "DeepSeek Harness",
        "copilot" => "Copilot",
        "cursor" => "Cursor",
        "gemini" => "Gemini",
        "grok" => "Grok Build",
        "kimi" => "Kimi",
        "opencode" => "OpenCode",
        "pi" => "Pi",
        "hermes" => "Hermes",
        "berry" => "Berry Agent",
        "zcode" => "ZCode",
        other => other,
    }
    .to_string()
}

/// What is known about a silence, in the order a person needs it: how long,
/// that the turn has not ended, what it can be, and what to do if it is not.
pub fn stall_notice(agent: &str, silent_ms: u64, last: bool) -> String {
    // Minutes as a person counts them: to the nearest one, never fewer than one.
    let minutes = ((silent_ms + 30_000) / 60_000).max(1);
    format!(
        "{agent} has sent nothing for {minutes} minute{s} and the turn is still open. \
         It may be waiting on the model or running a long tool call. \
         If this goes on for far longer than usual, stop the turn and send the message again.{last}",
        s = if minutes == 1 { "" } else { "s" },
        last = if last {
            format!(
                " This is the last time it is said until {agent} sends something; the turn stays open until it is stopped."
            )
        } else {
            String::new()
        }
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: u64 = 60_000;

    #[test]
    fn a_queued_prompt_gets_a_notice_sooner_and_never_more_than_three() {
        assert_eq!(queued_due(19_999, None, 0), None);
        assert_eq!(queued_due(20_000, None, 0), Some(20_000));
        assert_eq!(queued_due(20_000, Some(300_000), 1), None);
        assert_eq!(queued_due(400_000, Some(300_000), 1), Some(400_000));
        assert_eq!(queued_due(900_000, None, QUEUED_MAX_NOTICES), None);
        let text = queued_notice("Claude", 20_000, false);
        assert!(text.contains("Claude prompt"), "{text}");
        assert!(text.contains("waiting for a free turn slot"), "{text}");
        assert!(text.contains("20 seconds"), "{text}");
    }

    #[test]
    fn the_first_line_waits_three_minutes_and_a_repeat_five_from_whatever_came_last() {
        let first = Duration::from_secs(3 * 60);
        let repeat = Duration::from_secs(5 * 60);
        assert_eq!(stall_wait(0, first, repeat), first);
        assert_eq!(stall_wait(1, first, repeat), repeat);
        // Nothing yet; then the first line with the silence so far.
        assert_eq!(stall_due(3 * MIN - 1, None, 0, false, first, repeat), None);
        assert_eq!(
            stall_due(3 * MIN, None, 0, false, first, repeat),
            Some(3 * MIN)
        );
        // A repeat waits five minutes from the line — or from an event after it.
        assert_eq!(
            stall_due(9 * MIN, Some(5 * MIN - 1), 1, false, first, repeat),
            None
        );
        assert_eq!(
            stall_due(9 * MIN, Some(5 * MIN), 1, false, first, repeat),
            Some(9 * MIN)
        );
        assert_eq!(
            stall_due(4 * MIN, Some(6 * MIN), 1, false, first, repeat),
            None,
            "an event came after the line"
        );
        assert_eq!(
            stall_due(5 * MIN, Some(7 * MIN), 1, false, first, repeat),
            Some(5 * MIN)
        );
        assert_eq!(
            stall_due(60 * MIN, None, 1, false, first, repeat),
            None,
            "no line was said: nothing to repeat from"
        );
        // A person reading is never a silent agent; six lines and no more.
        assert_eq!(stall_due(90 * MIN, None, 0, true, first, repeat), None);
        assert_eq!(
            stall_due(
                90 * MIN,
                Some(90 * MIN),
                STALL_MAX_NOTICES,
                false,
                first,
                repeat
            ),
            None
        );
        assert_eq!(
            stall_due(
                90 * MIN,
                Some(90 * MIN),
                STALL_MAX_NOTICES - 1,
                false,
                first,
                repeat
            ),
            Some(90 * MIN)
        );
    }

    #[test]
    fn the_silence_is_said_in_the_agents_own_name_and_the_last_time_says_so() {
        assert_eq!(
            stall_notice("Claude", 89_999, false),
            "Claude has sent nothing for 1 minute and the turn is still open. It may be waiting on the model \
             or running a long tool call. If this goes on for far longer than usual, stop the turn and send \
             the message again."
        );
        assert!(
            stall_notice("DSH", 54 * 60_000, false)
                .starts_with("DSH has sent nothing for 54 minutes and the turn is still open.")
        );
        assert!(!stall_notice("DSH", 54 * 60_000, false).contains("last time"));
        assert!(
            stall_notice("DSH", 54 * 60_000, true)
                .ends_with("the turn stays open until it is stopped.")
        );
        assert_eq!(agent_label("dsh"), "DeepSeek Harness");
        assert_eq!(agent_label("claude"), "Claude");
        assert_eq!(agent_label("something-new"), "something-new");
    }
}
