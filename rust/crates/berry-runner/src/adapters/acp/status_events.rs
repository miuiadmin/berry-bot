//! ACP tool-kind/status mapping, error emission and blocked/interrupted
//! outcome events (W5-6). Extracted from `acp/mod.rs` to keep production lines
//! under the architecture-constitution ratchet.

use super::*;

pub(super) fn blocked_outcome(
    events: &crate::adapter::EventSink,
    turn_id: &str,
    turn_end_code: Option<String>,
) -> AdapterOutcome {
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let _ = events.send(AdapterEvent::new(BerryEventPayload::AgentStatusChanged {
        status: berry_protocol::AgentStatusRecord {
            status: "blocked".into(),
            reason: "blocked".into(),
            expected: Some(false),
            phase: Some("generating_text".into()),
            last_event_at: Some(at),
            at,
            ..Default::default()
        },
    }));
    let _ = events.send(AdapterEvent::new(BerryEventPayload::ErrorOccurred {
        error: berry_protocol::ErrorRecord {
            id: format!("dsh-turn-error-{}", turn_id),
            kind: "agent_blocked".into(),
            message: "turn blocked".into(),
            code: turn_end_code.clone(),
            retryable: Some(false),
            source: Some("dsh".to_string()),
            native_code: turn_end_code.clone(),
            scope: Some("turn".to_string()),
            ..Default::default()
        },
    }));
    AdapterOutcome {
        outcome: "failed".into(),
        stop_reason: Some("blocked".into()),
        num_turns: None,
        error: Some("turn blocked".to_string()),
    }
}

pub(super) fn interrupted_outcome(events: &crate::adapter::EventSink) -> AdapterOutcome {
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let _ = events.send(AdapterEvent::new(BerryEventPayload::AgentStatusChanged {
        status: berry_protocol::AgentStatusRecord {
            status: "interrupted".into(),
            reason: "interrupted".into(),
            expected: Some(false),
            last_event_at: Some(at),
            at,
            ..Default::default()
        },
    }));
    AdapterOutcome {
        outcome: "interrupted".into(),
        stop_reason: Some("interrupted".into()),
        num_turns: None,
        error: None,
    }
}
