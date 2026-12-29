//! A turn that ends on anything but a text reply is said to have ended, and
//! on what: the sign of its end is not shown anywhere, and a collapsed
//! "Reasoning" as the last thing on screen reads as a dropped connection. The
//! runner sees every event of its turn, so it says it, before `turn.ended`, as
//! a line kept in the conversation (`in_transcript`).
//!
//! The other thing a turn can leave unsaid — that it is still open and silent
//! — is said by the watch in `turn.rs`, in the words the hub shares
//! (`berry_protocol::turn_notices`, re-exported here).

use berry_protocol::{BerryEventPayload, ToolKind};

pub use berry_protocol::turn_notices::{
    STALL_CODE, STALL_FIRST, STALL_MAX_NOTICES, STALL_RECHECK, STALL_REPEAT, agent_label,
    stall_due, stall_notice, stall_wait,
};

/// The `code` of the notice that says how a turn ended without a text reply.
pub const TURN_END_CODE: &str = "turn.ended_without_reply";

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
    ///
    /// Order-independent (Constitution G7, parity with
    /// `berry_domain::CommutativeTurnEndReading`): once a non-empty text/image
    /// reply was produced, no later thinking or tool event can erase it; once
    /// the runner spoke, no later agent event makes the turn look silent.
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
            // An image is a visible reply (matches the domain classifier).
            BerryEventPayload::ArtifactImage { .. } => {
                *self = Self::Text;
            }
            BerryEventPayload::ThinkingDelta { delta, .. } => {
                let added = delta.chars().count();
                *self = match self {
                    Self::Thinking { characters } => Self::Thinking {
                        characters: *characters + added,
                    },
                    // A text reply or a word from the runner is never erased
                    // by reasoning that arrives afterwards.
                    Self::Text | Self::Spoke => (*self).clone(),
                    _ => Self::Thinking { characters: added },
                };
            }
            BerryEventPayload::ThinkingSnapshot { text, .. } => {
                if !matches!(self, Self::Text | Self::Spoke) {
                    *self = Self::Thinking {
                        characters: text.chars().count(),
                    };
                }
            }
            BerryEventPayload::ThinkingSettled {
                final_text: text, ..
            } => {
                // Closing an open thinking stream at turn end never erases a
                // text reply already produced in this turn (Constitution G7).
                if !matches!(self, Self::Text | Self::Spoke) {
                    *self = Self::Thinking {
                        characters: text.chars().count(),
                    };
                }
            }
            BerryEventPayload::ToolStarted { tool }
            | BerryEventPayload::ToolUpdated { tool }
            | BerryEventPayload::ToolOutput { tool }
            | BerryEventPayload::ToolDiff { tool }
            | BerryEventPayload::ToolCompleted { tool }
            | BerryEventPayload::ToolFailed { tool } => {
                if !matches!(self, Self::Text | Self::Spoke) {
                    *self = Self::Tool {
                        name: tool.name.clone().unwrap_or_default(),
                        failed: matches!(payload, BerryEventPayload::ToolFailed { .. }),
                        kind: tool.kind,
                    };
                }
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
        // A text reply already produced is never erased by later reasoning,
        // and whitespace is no reply either (Constitution G7).
        reading.observe(&thought("x"));
        assert_eq!(reading, TurnEndReading::Text);
        reading.observe(&text("  \n"));
        assert_eq!(reading, TurnEndReading::Text);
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

    fn apply_sequence(seq: &[BerryEventPayload]) -> TurnEndReading {
        let mut reading = TurnEndReading::Nothing;
        for payload in seq {
            reading.observe(payload);
        }
        reading
    }

    #[test]
    fn text_reply_is_not_erased_by_later_thinking_or_tool_events() {
        // Order-independence (Constitution G7): a reply followed by reasoning
        // or another tool must not turn into "ended without a reply".
        let text = text("Hello.");
        let thought = thought("reasoning after the reply");
        let tool = tool(ToolKind::Execute);
        let reading = apply_sequence(&[text.clone(), thought.clone()]);
        assert_eq!(reading, TurnEndReading::Text);
        assert_eq!(turn_end_notice("Claude", &reading), None);
        let reading = apply_sequence(&[text.clone(), tool.clone()]);
        assert_eq!(reading, TurnEndReading::Text);
        assert_eq!(turn_end_notice("Claude", &reading), None);

        // A notice from the runner is sticky against later reasoning / tools.
        let notice = BerryEventPayload::Notice {
            severity: None,
            title: None,
            description: None,
            message: Some("something".into()),
            code: None,
            source: None,
            data: None,
            in_transcript: None,
        };
        for payload in [&thought, &tool] {
            let reading = apply_sequence(&[notice.clone(), payload.clone()]);
            assert_eq!(reading, TurnEndReading::Spoke);
            assert_eq!(turn_end_notice("Claude", &reading), None);
        }
    }

    #[test]
    fn image_artifact_counts_as_a_visible_reply() {
        let image = BerryEventPayload::ArtifactImage {
            image_id: "img-1".into(),
            file_name: None,
            mime_type: None,
            source: None,
            path: None,
            status: None,
        };
        let reading = apply_sequence(&[image, thought("later thinking")]);
        assert_eq!(reading, TurnEndReading::Text);
        assert_eq!(turn_end_notice("Claude", &reading), None);
    }

    #[test]
    fn runner_reading_agrees_with_the_domain_commutative_classifier() {
        use berry_domain::CommutativeTurnEndReading;

        let payloads: Vec<BerryEventPayload> = vec![
            thought("thinking a bit"),
            text("Final answer."),
            tool(ToolKind::Execute),
        ];
        // Every ordering of these three events must classify the same way.
        let permutations: [&[usize]; 6] = [
            &[0, 1, 2],
            &[0, 2, 1],
            &[1, 0, 2],
            &[1, 2, 0],
            &[2, 0, 1],
            &[2, 1, 0],
        ];
        for order in permutations {
            let seq: Vec<BerryEventPayload> = order.iter().map(|&i| payloads[i].clone()).collect();
            let reading = apply_sequence(&seq);
            let mut domain = CommutativeTurnEndReading::default();
            for payload in &seq {
                domain.observe(payload);
            }
            let runner_wants_notice = turn_end_notice("Claude", &reading).is_some();
            assert_eq!(
                runner_wants_notice,
                domain.needs_silent_end_notice(),
                "order {order:?} disagrees: runner={reading:?} domain={domain:?}"
            );
        }

        // A thinking-only turn still ends with a notice in both.
        let silent = vec![thought("only thinking")];
        let reading = apply_sequence(&silent);
        let mut domain = CommutativeTurnEndReading::default();
        for payload in &silent {
            domain.observe(payload);
        }
        assert!(turn_end_notice("Claude", &reading).is_some());
        assert!(domain.needs_silent_end_notice());
    }
}
