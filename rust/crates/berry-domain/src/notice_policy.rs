//! Outbound notification policy for derived `NoticeRecord`s (W0-01).
//!
//! Pure: decides whether a record should reach outbound channels and on which
//! `(channel, target)` pairs, and sanitizes user-visible text before it enters
//! the durable outbox. Shared by the hub notice planner and the store's
//! same-transaction outbox enqueue so both apply one policy.

use std::collections::BTreeMap;

use berry_protocol::notice_codes::{ChannelMask, Severity};
use berry_protocol::{NoticeLifecycle, NoticeRecord};

pub const MAX_OUTBOX_PAYLOAD_BYTES: usize = 64 * 1024;

/// The policy gate for which derived records should notify outbound. Inline /
/// transcript delivery still happens through the event stream / snapshots.
pub fn should_notify(record: &NoticeRecord) -> bool {
    let terminal = matches!(
        record.lifecycle,
        NoticeLifecycle::Terminal | NoticeLifecycle::Instant
    );
    match record.code.as_str() {
        "model.error" | "model.rate_limited" => record.lifecycle == NoticeLifecycle::Terminal,
        "context.overflow" => terminal && record.severity == Severity::Critical,
        "context.compaction" => terminal && record.severity == Severity::Error,
        // Fallback / provider reroute rows are warnings with in_transcript;
        // manual user switches are Info and never pushed.
        "model.route.changed" => terminal && record.in_transcript,
        "model.switch_refused"
        | "model.quota_exhausted"
        | "model.auth_failed"
        | "context.too_long"
        | "agent.abnormal" => terminal,
        "agent.exited" => terminal && record.severity >= Severity::Error,
        "background.task.attention" | "background.task.failed" | "background.task.lost" => terminal,
        "subagent.failed" | "workflow.failed" => terminal,
        "agent.notify" | "turn.stalled" => terminal,
        // Permission/question prompts notify once when they open; resolution
        // rows stay inline.
        "permission.requested" | "question.requested" => {
            record.lifecycle == NoticeLifecycle::Started
        }
        // The legacy pipeline still handles these during the transition.
        "turn.failed" | "turn.cancelled" | "session.title.changed" => false,
        _ => false,
    }
}

/// Sanitize a record before it enters the durable outbox or an outbound
/// channel: redact credentials/tokens and cap user-visible text.
pub fn sanitize_record(record: &mut NoticeRecord) {
    if let Some(title) = record.title.as_mut() {
        *title = sanitize_text(title, 200);
    }
    if let Some(message) = record.message.as_mut() {
        *message = sanitize_text(message, 2000);
    }
}

pub fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let redacted = berry_protocol::bots::redact_secrets(raw);
    if redacted.chars().count() <= max_chars {
        return redacted;
    }
    let mut out: String = redacted.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Outbound channels for a notify-worthy record: `(channel, target)` pairs.
pub fn channels_for(record: &NoticeRecord) -> Vec<(&'static str, &'static str)> {
    let spec = berry_protocol::notice_codes::spec(&record.code);
    let mut out = Vec::new();
    if spec.channels.contains(ChannelMask::PUSH) {
        // Native first (lower outbox id): a delivered native push suppresses
        // the Web Push fallback for the same notice — one OS notification.
        out.push(("native_push", ""));
        out.push(("webpush", ""));
    }
    if spec.channels.contains(ChannelMask::WEBHOOK)
        || spec.channels.contains(ChannelMask::TELEGRAM)
        || spec.channels.contains(ChannelMask::SERVERCHAN)
    {
        // ServerChan has the tight daily budget: only quota/auth/critical
        // notices spend it.
        let target = if record.severity >= Severity::Critical
            || matches!(
                record.code.as_str(),
                "model.quota_exhausted" | "model.auth_failed"
            ) {
            "all"
        } else {
            "noserverchan"
        };
        out.push(("sinks", target));
    }
    out
}

/// Serialize a sanitized record for the outbox, trimming optional data/params
/// when the payload exceeds the outbox's byte cap.
pub fn outbox_payload(record: &NoticeRecord) -> String {
    let mut payload = serde_json::to_string(record).unwrap_or_default();
    if payload.len() > MAX_OUTBOX_PAYLOAD_BYTES {
        let mut trimmed = record.clone();
        trimmed.data = None;
        trimmed.params = None;
        payload = serde_json::to_string(&trimmed).unwrap_or_default();
    }
    payload
}

/// The durable notification-state key for one record, rendered from the
/// registry's `DedupeSpec.key_template` (W0-01). `notice_id` is the fallback
/// for any field the record does not carry.
pub fn dedupe_key(
    record: &NoticeRecord,
    session_id: Option<&str>,
    event_id: Option<&str>,
) -> String {
    let spec = berry_protocol::notice_codes::spec(&record.code).dedupe;
    let mut fields: BTreeMap<String, String> = BTreeMap::new();
    let mut insert = |key: &str, value: Option<&str>| {
        if let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) {
            fields.insert(key.to_string(), value.to_string());
        }
    };
    insert("eventId", event_id.or(record.source_event_id.as_deref()));
    insert(
        "session",
        session_id
            .or(record.scope.session_id.as_deref())
            .or(record.scope.turn_id.as_deref()),
    );
    insert("turn", record.scope.turn_id.as_deref());
    insert("model", record.model.as_ref().map(|m| m.model.as_str()));
    insert(
        "hash",
        record
            .params
            .as_ref()
            .and_then(|v| v.get("hash"))
            .and_then(|v| v.as_str()),
    );
    if let Some(links) = &record.links {
        insert("requestId", links.request_id.as_deref());
        insert("switchId", links.switch_id.as_deref());
        insert("errorChainId", links.error_id.as_deref());
        insert("compactionId", links.compaction_id.as_deref());
        insert("taskId", links.task_id.as_deref());
        insert("agentId", links.agent_id.as_deref());
        insert("workflowId", links.workflow_id.as_deref());
        insert("switchIdTrigger", links.switch_id_trigger.as_deref());
    }
    if let Some(params) = record.params.as_ref().and_then(|v| v.as_object()) {
        for (key, value) in params {
            let text = match value {
                serde_json::Value::String(text) => text.clone(),
                serde_json::Value::Number(number) => number.to_string(),
                serde_json::Value::Bool(flag) => flag.to_string(),
                _ => continue,
            };
            let static_key: &'static str = match key.as_str() {
                "turn" => "turn",
                "model" => "model",
                "occurrence" => "occurrence",
                "threshold" => "threshold",
                "reason" => "reason",
                "limitType" => "limitType",
                "resetsAt" => "resetsAt",
                "code" => "code",
                "scope" => "scope",
                "hash" => "hash",
                "key" => "key",
                _ => continue,
            };
            insert(static_key, Some(&text));
        }
    }
    if let Some(data) = &record.data {
        insert("model", data.model.as_deref());
    }
    spec.render_key(&fields, &record.notice_id)
}

#[cfg(test)]
mod dedupe_key_tests {
    use super::*;
    use berry_protocol::{NoticeLinks, NoticeScope};

    #[test]
    fn template_fields_render_from_record_links_and_fallback_to_notice_id() {
        let record = NoticeRecord {
            notice_id: "perm:req-1".into(),
            code: "permission.requested".into(),
            links: Some(NoticeLinks {
                request_id: Some("req-1".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(dedupe_key(&record, Some("s1"), Some("ev1")), "perm:req-1");

        let missing = NoticeRecord {
            notice_id: "perm:req-2".into(),
            code: "permission.requested".into(),
            scope: NoticeScope {
                session_id: Some("s1".into()),
                ..Default::default()
            },
            ..Default::default()
        };
        assert_eq!(
            dedupe_key(&missing, Some("s1"), Some("ev2")),
            "perm:perm:req-2"
        );
    }
}

#[cfg(test)]
mod permission_question_policy_tests {
    use super::*;
    use berry_protocol::NoticeLifecycle;

    #[test]
    fn permission_and_question_notify_only_while_started() {
        for code in ["permission.requested", "question.requested"] {
            let started = NoticeRecord {
                code: code.into(),
                lifecycle: NoticeLifecycle::Started,
                ..Default::default()
            };
            assert!(should_notify(&started), "{code} started");
            let resolved = NoticeRecord {
                code: code.into(),
                lifecycle: NoticeLifecycle::Resolved,
                ..Default::default()
            };
            assert!(!should_notify(&resolved), "{code} resolved");
        }
        let title = NoticeRecord {
            code: "session.title.changed".into(),
            lifecycle: NoticeLifecycle::Terminal,
            ..Default::default()
        };
        assert!(!should_notify(&title));
    }
}
