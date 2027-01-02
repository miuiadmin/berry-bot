//! Compatibility wrapper for the shared `berry-domain` session reducer
//! (`2.2-W1-01`). Store's only extra concern is the append-path skip for
//! timeline-only events that cannot affect the persisted `session_state` row.

use berry_protocol::BerryEventPayload;

pub use berry_domain::projection::*;

/// Whether an event can change the persisted `session_state` projection.
/// Timeline-only events (stream snapshots/deltas, settled messages, title
/// changes, task notices, unknown) are no-ops in
/// [`SessionProjection::apply_event`]; the append path skips the projection
/// load/save for them — a streaming delta burst must not rewrite a
/// megabyte-sized state row for every delta.
pub fn projection_affected(payload: &BerryEventPayload) -> bool {
    !matches!(
        payload,
        BerryEventPayload::SessionTitleChanged { .. }
            | BerryEventPayload::MessageSnapshot { .. }
            | BerryEventPayload::MessageDelta { .. }
            | BerryEventPayload::MessageSettled { .. }
            | BerryEventPayload::ThinkingSnapshot { .. }
            | BerryEventPayload::ThinkingDelta { .. }
            | BerryEventPayload::ThinkingSettled { .. }
            | BerryEventPayload::SessionTasksChanged { .. }
            | BerryEventPayload::Unknown
    )
}

/// Derive the W5-6 status summary from a stored projection without replaying
/// events. Shared with the client view derivation (single status source).
pub fn status_summary(projection: &SessionStateProjection) -> berry_protocol::SessionStatusSummary {
    projection.status_summary()
}
