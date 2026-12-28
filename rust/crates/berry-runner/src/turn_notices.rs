//! The two things a turn can leave unsaid, and that the runner says itself.
//!
//! An open turn is not a sign of life. A turn may sit for an hour on a model
//! call that never reached the gateway — the prompt taken, the process
//! answering, the hub with no error to show — and the person looking at a
//! spinning stop button cannot tell a slow model from a dead connection. So a
//! turn that stays open and hears nothing from the agent is said to be silent:
//! first after three minutes, then every five, six times at most, in the words
//! of the agent's own name. And a turn that ends on anything but a text reply
//! — a thinking block, a tool call — is said to have ended, and on what: the
//! sign of its end is not shown anywhere, and a collapsed "Reasoning" as the
//! last thing on screen reads as a dropped connection.
//!
//! Both say the state of things and decide nothing: no resend, no stop, no
//! change to the turn. The old stack kept them as lines of the conversation
//! (cli `TurnStallWatch`, hub `turnNotices`), so here they are notices kept in
//! the transcript (`in_transcript`), not passing toasts.

use berry_protocol::{BerryEventPayload, ToolKind};
use std::time::Duration;

/// How long a turn that is still open may hear nothing from the agent before
/// that is said. Past any ordinary step, short of the time after which a
/// person starts sending the message again.
pub const STALL_FIRST: Duration = Duration::from_secs(180);
/// How often the silence is said again while it goes on.
pub const STALL_REPEAT: Duration = Duration::from_secs(300);
/// How many times the silence of one turn is spoken of; the last notice says
/// that it is the last. A turn left open for hours must not fill the chat.
pub const STALL_MAX_NOTICES: usize = 6;
/// How often the watch looks again while the agent is waiting on the person.
pub const STALL_RECHECK: Duration = Duration::from_secs(15);

/// The `code` of the notice that says a turn is still open and silent.
pub const STALL_CODE: &str = "turn.stalled";
/// The `code` of the notice that says how a turn ended without a text reply.
pub const TURN_END_CODE: &str = "turn.ended_without_reply";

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

/// What one turn's events say its last output was.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum TurnEndReading {
    /// The agent produced nothing that could be a turn's last output.
    #[default]
    Nothing,
    /// The runner itself spoke after the agent's last output — a notice, an
    /// error, a permission or a question card: the end needs no saying.
    Spoke,
    /// A text reply.
    Text,
    /// A thinking block of `characters` characters.
    Thinking { characters: usize },
    /// A tool call, failed or not; `kind` tells a call that waits for the
    /// person (a question, a plan to approve) from any other.
    Tool {
        name: String,
        failed: bool,
        kind: ToolKind,
    },
}

impl TurnEndReading {
    /// Fold one event of the turn into the reading, oldest first. Only what
    /// the agent produced and what the runner itself said move it; streaming
    /// bookkeeping (usage, plans, subagents) does not.
    pub fn observe(&mut self, payload: &BerryEventPayload) {
        match payload {
            BerryEventPayload::MessageDelta { delta, .. } => {
                if !delta.trim().is_empty() {
                    *self = Self::Text;
                }
            }
            BerryEventPayload::MessageSnapshot { text, .. }
            | BerryEventPayload::MessageSettled {
                final_text: text, ..
            } => {
                if !text.trim().is_empty() {
                    *self = Self::Text;
                }
            }
            BerryEventPayload::ThinkingDelta { delta, .. } => {
                let added = delta.chars().count();
                *self = match self {
                    Self::Thinking { characters } => Self::Thinking {
                        characters: *characters + added,
                    },
                    _ => Self::Thinking { characters: added },
                };
            }
            BerryEventPayload::ThinkingSnapshot { text, .. }
            | BerryEventPayload::ThinkingSettled {
                final_text: text, ..
            } => {
                *self = Self::Thinking {
                    characters: text.chars().count(),
                };
            }
            BerryEventPayload::ToolStarted { tool }
            | BerryEventPayload::ToolUpdated { tool }
            | BerryEventPayload::ToolOutput { tool }
            | BerryEventPayload::ToolDiff { tool }
            | BerryEventPayload::ToolCompleted { tool }
            | BerryEventPayload::ToolFailed { tool } => {
                *self = Self::Tool {
                    name: tool.name.clone().unwrap_or_default(),
                    failed: matches!(payload, BerryEventPayload::ToolFailed { .. }),
                    kind: tool.kind,
                };
            }
            BerryEventPayload::ErrorOccurred { .. }
            | BerryEventPayload::ErrorRetry { .. }
            | BerryEventPayload::ErrorResolved { .. }
            | BerryEventPayload::Notice { .. }
            | BerryEventPayload::PermissionRequested { .. }
            | BerryEventPayload::PermissionResolved { .. }
            | BerryEventPayload::PermissionCancelled { .. }
            | BerryEventPayload::QuestionRequested { .. }
            | BerryEventPayload::QuestionResolved { .. }
            | BerryEventPayload::QuestionCancelled { .. } => *self = Self::Spoke,
            _ => {}
        }
    }

    /// A tool call a turn may end on because it waits for the person: a
    /// question, or a plan to approve.
    fn ends_on_a_wait(&self) -> bool {
        matches!(
            self,
            Self::Tool {
                kind: ToolKind::Question | ToolKind::SwitchMode,
                ..
            }
        )
    }
}

/// The line that says a turn ended without a text reply and what its last
/// output was; `None` when the end needs no saying — a text reply ended it,
/// the agent produced nothing, the runner spoke after the agent's last output,
/// or the turn ended on a tool that waits for the person.
pub fn turn_end_notice(agent: &str, reading: &TurnEndReading) -> Option<String> {
    match reading {
        TurnEndReading::Thinking { characters } => Some(format!(
            "{agent} ended this turn without a text reply. Its last output was a thinking block \
             ({characters} characters). Send a message to continue."
        )),
        TurnEndReading::Tool { name, failed, .. } => {
            if reading.ends_on_a_wait() {
                return None;
            }
            let what = if name.trim().is_empty() {
                "a tool result".to_string()
            } else {
                format!("the tool call {name}")
            };
            Some(format!(
                "{agent} ended this turn without a text reply. Its last output was {what}{which}. \
                 Send a message to continue.",
                which = if *failed { ", which failed" } else { "" }
            ))
        }
        TurnEndReading::Nothing | TurnEndReading::Spoke | TurnEndReading::Text => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{StreamRef, ToolCallRecord, ToolStatus};

    fn text(delta: &str) -> BerryEventPayload {
        BerryEventPayload::MessageDelta {
            stream: StreamRef::text("s1"),
            offset: 0,
            delta: delta.to_string(),
            revision: None,
        }
    }

    fn thought(delta: &str) -> BerryEventPayload {
        BerryEventPayload::ThinkingDelta {
            stream: StreamRef::reasoning("r1"),
            offset: 0,
            delta: delta.to_string(),
            revision: None,
        }
    }

    fn tool(kind: ToolKind) -> BerryEventPayload {
        BerryEventPayload::ToolCompleted {
            tool: ToolCallRecord {
                call_id: "c1".into(),
                name: Some("read_file".into()),
                kind,
                status: ToolStatus::Completed,
                ..Default::default()
            },
        }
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

    fn read_tool() -> TurnEndReading {
        TurnEndReading::Tool {
            name: "read_file".into(),
            failed: false,
            kind: ToolKind::Read,
        }
    }

    #[test]
    fn a_turn_is_read_by_its_last_output_unless_the_runner_spoke_after_it() {
        let mut reading = TurnEndReading::Nothing;
        reading.observe(&thought("abc"));
        reading.observe(&thought("de"));
        assert_eq!(reading, TurnEndReading::Thinking { characters: 5 });
        reading.observe(&tool(ToolKind::Read));
        assert_eq!(reading, read_tool());
        reading.observe(&text("done"));
        assert_eq!(reading, TurnEndReading::Text);
        // Whitespace is no reply.
        reading.observe(&thought("x"));
        reading.observe(&text("  \n"));
        assert_eq!(reading, TurnEndReading::Thinking { characters: 1 });
        // A notice of the runner's own after the last output: nothing to say.
        reading.observe(&BerryEventPayload::Notice {
            severity: None,
            title: None,
            description: None,
            message: Some("still at it".into()),
            code: None,
            source: None,
            data: None,
            in_transcript: None,
        });
        assert_eq!(reading, TurnEndReading::Spoke);
        // Bookkeeping moves nothing.
        reading.observe(&text("fine"));
        reading.observe(&BerryEventPayload::SessionStateChanged {
            state: "idle".into(),
        });
        assert_eq!(reading, TurnEndReading::Text);
    }

    #[test]
    fn the_end_is_said_for_a_thinking_block_or_a_tool_call_and_not_otherwise() {
        let said = turn_end_notice("DSH", &TurnEndReading::Thinking { characters: 33_739 });
        assert_eq!(
            said.as_deref(),
            Some(
                "DSH ended this turn without a text reply. Its last output was a thinking block \
                 (33739 characters). Send a message to continue."
            )
        );
        let call = TurnEndReading::Tool {
            name: "bash".into(),
            failed: false,
            kind: ToolKind::Execute,
        };
        assert_eq!(
            turn_end_notice("DSH", &call).as_deref(),
            Some(
                "DSH ended this turn without a text reply. Its last output was the tool call bash. \
                 Send a message to continue."
            )
        );
        assert_eq!(
            turn_end_notice(
                "DSH",
                &TurnEndReading::Tool {
                    name: String::new(),
                    failed: true,
                    kind: ToolKind::Mcp,
                }
            )
            .as_deref(),
            Some(
                "DSH ended this turn without a text reply. Its last output was a tool result, which failed. \
                 Send a message to continue."
            )
        );
        // A turn that ended on a question or a plan to approve waits for the person.
        for kind in [ToolKind::Question, ToolKind::SwitchMode] {
            assert_eq!(
                turn_end_notice(
                    "DSH",
                    &TurnEndReading::Tool {
                        name: "ask".into(),
                        failed: false,
                        kind
                    }
                ),
                None
            );
        }
        assert_eq!(turn_end_notice("DSH", &TurnEndReading::Text), None);
        assert_eq!(turn_end_notice("DSH", &TurnEndReading::Nothing), None);
        assert_eq!(turn_end_notice("DSH", &TurnEndReading::Spoke), None);
    }
}
