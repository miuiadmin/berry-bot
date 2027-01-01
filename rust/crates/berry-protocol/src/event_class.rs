//! Event classification shared by every layer (MF-21).
//!
//! One list says which events are **conversation content**: a line a person
//! reads in the transcript. Only those advance a session's content revision
//! (`transcriptSeq`) — and with it the unread mark. Live status and progress
//! events (background tasks, subagents, workflows, retries) change the
//! session's state without making a conversation the person already read
//! unread again (2026-12-29: background jobs alone kept conversations unread).

/// Event types that are conversation content, in the wire spelling.
pub const CONTENT_EVENT_TYPES: &[&str] = &[
    "message.settled",
    "notice",
    "command.completed",
    "artifact.image",
    "artifact.diff",
    "artifact.file",
    "error.occurred",
    "context.compaction.started",
    "context.compaction.summary",
    "context.compaction.completed",
    "context.compaction.failed",
    "plan.updated",
    "plan.removed",
    "goal.command",
    "goal.updated",
    "goal.cleared",
    "permission.requested",
    "permission.resolved",
    "permission.cancelled",
    "question.requested",
    "question.resolved",
    "question.cancelled",
];

/// Whether `event_type` is conversation content (see [`CONTENT_EVENT_TYPES`]).
pub fn is_content_event(event_type: &str) -> bool {
    CONTENT_EVENT_TYPES.contains(&event_type)
}

/// The same list as the body of a SQL `IN (...)`: single-quoted names joined
/// by commas.
pub fn content_event_types_sql() -> String {
    CONTENT_EVENT_TYPES
        .iter()
        .map(|name| format!("'{name}'"))
        .collect::<Vec<_>>()
        .join(",")
}
