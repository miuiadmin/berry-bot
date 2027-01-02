//! `TurnEnded` → notice derivation, split from `notice.rs` to stay under A3.

use berry_protocol::{
    BerryEvent, NoticeActor, NoticeLifecycle, NoticeLinks, NoticeRecord, NoticeScope, Severity,
};

use crate::notice::NoticeState;
use berry_protocol::notice_codes;

impl NoticeState {
    pub(super) fn on_turn_ended(
        &mut self,
        event: &BerryEvent,
        outcome: &str,
        stop_reason: Option<&str>,
        error: Option<&str>,
        error_id: Option<&str>,
    ) -> Vec<NoticeRecord> {
        let normalized = outcome.trim().to_ascii_lowercase();
        if normalized == "completed" {
            return Vec::new();
        }
        let cancelled = matches!(normalized.as_str(), "cancelled" | "canceled");
        let code = if cancelled {
            "turn.cancelled"
        } else {
            "turn.failed"
        };
        let spec = notice_codes::spec(code);
        let turn_key = event
            .turn_id
            .clone()
            .unwrap_or_else(|| event.event_id.clone());
        let notice_id = format!(
            "{}:{}:{}",
            if cancelled {
                "turn-cancelled"
            } else {
                "turn-failed"
            },
            event.session_id,
            turn_key
        );
        let title = if cancelled {
            "Turn cancelled".to_string()
        } else {
            "Turn failed".to_string()
        };
        let detail = error
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| stop_reason.map(str::trim).filter(|s| !s.is_empty()))
            .unwrap_or(if cancelled {
                "Turn cancelled"
            } else {
                "Turn failed"
            });
        let record = NoticeRecord {
            notice_id,
            code: code.into(),
            category: spec.family,
            topic: spec.topic,
            severity: if cancelled {
                Severity::Info
            } else {
                Severity::Error
            },
            lifecycle: NoticeLifecycle::Instant,
            scope: NoticeScope {
                session_id: Some(event.session_id.clone()),
                turn_id: event.turn_id.clone(),
                visibility: Some("session".into()),
            },
            actor: NoticeActor::Hub,
            links: Some(NoticeLinks {
                turn_id: event.turn_id.clone(),
                error_id: error_id.map(str::to_string),
                ..Default::default()
            }),
            message: Some(detail.to_string()),
            title: Some(title),
            i18n_key: Some(spec.i18n_key.into()),
            params: Some(serde_json::json!({
                "turn": event.turn_id.as_deref().unwrap_or("current"),
                "outcome": normalized,
                "stopReason": stop_reason.unwrap_or(""),
            })),
            in_transcript: false,
            counts_as_unread: !cancelled,
            created_at: event.timestamp,
            updated_at: event.timestamp,
            anchor_seq: event.seq,
            source_event_id: Some(event.event_id.clone()),
            ..Default::default()
        };
        vec![self.upsert(record)]
    }
}
