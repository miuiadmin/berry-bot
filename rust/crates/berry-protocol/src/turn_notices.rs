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
