//! Deterministic event identity: the same native occurrence always derives
//! the same `eventId`, so retries / replays / multi-path delivery dedupe.

use sha2::{Digest, Sha256};

/// Stable identity inputs. `revision` distinguishes deliberate rewrites of the
/// same native item (e.g. a re-issued snapshot); everything else is required.
#[derive(Debug, Clone, Default)]
pub struct EventIdInput<'a> {
    pub session_id: &'a str,
    pub agent: Option<&'a str>,
    pub native_session_id: Option<&'a str>,
    pub native_turn_id: Option<&'a str>,
    pub native_item_id: Option<&'a str>,
    pub event_type: &'a str,
    pub revision: Option<i64>,
}

/// Derive a stable id from native identity, shaped `evt_<32 hex>`.
pub fn derive_event_id(input: &EventIdInput<'_>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"berry.event.v1");
    let parts: [Option<&str>; 6] = [
        Some(input.session_id),
        input.agent,
        input.native_session_id,
        input.native_turn_id,
        input.native_item_id,
        Some(input.event_type),
    ];
    for part in parts {
        hasher.update([0x1f]);
        hasher.update(part.unwrap_or("").as_bytes());
    }
    hasher.update([0x1f]);
    if let Some(rev) = input.revision {
        hasher.update(rev.to_string().as_bytes());
    }
    let digest = hasher.finalize();
    format!("evt_{}", hex::encode(&digest[..16]))
}

impl crate::event::BerryEvent {
    /// Derive this event's id from its own source identity (convenience for
    /// producers that build the envelope first).
    pub fn derived_event_id(&self, revision: Option<i64>) -> String {
        derive_event_id(&EventIdInput {
            session_id: &self.session_id,
            agent: self.source.agent.as_deref(),
            native_session_id: self.source.native_session_id.as_deref(),
            native_turn_id: self
                .turn_id
                .as_deref()
                .or(self.source.native_turn_id.as_deref()),
            native_item_id: self.source.native_item_id.as_deref(),
            event_type: self.payload.type_name(),
            revision,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> EventIdInput<'static> {
        EventIdInput {
            session_id: "sess-1",
            agent: Some("claude"),
            native_session_id: Some("ns-1"),
            native_turn_id: Some("nt-1"),
            native_item_id: Some("ni-1"),
            event_type: "tool.started",
            revision: None,
        }
    }

    #[test]
    fn stable_across_calls() {
        let a = derive_event_id(&base());
        let b = derive_event_id(&base());
        assert_eq!(a, b);
        assert!(a.starts_with("evt_"));
        assert_eq!(a.len(), 4 + 32);
    }

    #[test]
    fn distinguishes_parts() {
        let a = derive_event_id(&base());
        let mut other = base();
        other.native_item_id = Some("ni-2");
        assert_ne!(a, derive_event_id(&other));
        let mut rev = base();
        rev.revision = Some(1);
        assert_ne!(a, derive_event_id(&rev));
    }

    #[test]
    fn optional_parts_are_stable() {
        let mut x = base();
        x.agent = None;
        x.native_session_id = None;
        let a = derive_event_id(&x);
        assert_eq!(a, derive_event_id(&x));
    }
}
