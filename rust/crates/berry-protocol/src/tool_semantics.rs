//! Shared tool-record semantics (Berry 2.0 Constitution G1 / G6).
//!
//! One authoritative rule says which events speak of a tool call
//! ([`tool_reading`]), how a reading folds into what is known
//! ([`merge_tool_record`]), and how a turn's end closes a tool left open
//! ([`close_tool_record`]). Store projection, the append path, the client
//! state machine and the golden-trace kit all call these functions instead of
//! keeping parallel copies.

use crate::event::BerryEventPayload;
use crate::records::{ToolCallRecord, ToolStatus};

/// The tool record an event carries, and the status its kind implies when the
/// record leaves that open (`None` for an event that only adds to what is
/// known). `None` for every other kind of event.
///
/// The one place that says which events speak of a tool call: the store
/// projection, the append path, the client state machine and the golden-trace
/// kit all use this function instead of keeping parallel copies.
pub fn tool_reading(payload: &BerryEventPayload) -> Option<(&ToolCallRecord, Option<ToolStatus>)> {
    use crate::event::BerryEventPayload::*;
    match payload {
        ToolStarted { tool } => Some((tool, Some(ToolStatus::InProgress))),
        ToolUpdated { tool } | ToolOutput { tool } | ToolDiff { tool } => Some((tool, None)),
        ToolCompleted { tool } => Some((tool, Some(ToolStatus::Completed))),
        ToolFailed { tool } => Some((tool, Some(ToolStatus::Failed))),
        ToolCancelled { tool } => Some((tool, Some(ToolStatus::Cancelled))),
        _ => None,
    }
}

/// Fold one reading of a tool call into what was known of it.
///
/// A reading that leaves the status open takes the status its kind implies —
/// or, when the kind implies none, what was known, or "in progress" for a call
/// not seen before; a terminal status implied is always taken. What the
/// reading carries of the call then replaces what was known of it.
pub fn merge_tool_record(
    existing: Option<&ToolCallRecord>,
    reading: &ToolCallRecord,
    implied: Option<ToolStatus>,
) -> ToolCallRecord {
    let existed = existing.is_some();
    let mut merged = existing.cloned().unwrap_or_default();
    let mut reading = reading.clone();
    if reading.status == ToolStatus::Pending {
        reading.status = match implied {
            Some(status) if status.is_terminal() => status,
            Some(status) if !existed || merged.status == ToolStatus::Pending => status,
            Some(_) => merged.status,
            None if !existed || merged.status == ToolStatus::Pending => ToolStatus::InProgress,
            None => merged.status,
        };
    }
    merged.merge_from(&reading);
    merged.call_id = reading.call_id;
    merged
}

/// Close a tool record the way the end of its turn closes a tool left open: a
/// tool cannot still be doing foreground work once its turn is over (the
/// adapter hands whatever is left open to the background axis). Says whether
/// the record changed. A record already over is left alone.
pub fn close_tool_record(record: &mut ToolCallRecord, ended_at: Option<i64>) -> bool {
    if record.status.is_terminal() {
        return false;
    }
    record.status = ToolStatus::Cancelled;
    if record.completed_at.is_none() {
        record.completed_at = ended_at;
    }
    if record.status_detail.is_none() {
        record.status_detail = Some("turn ended".to_string());
    }
    true
}
