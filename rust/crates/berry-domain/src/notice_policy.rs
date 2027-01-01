//! Outbound notification policy for derived `NoticeRecord`s (W0-01).
//!
//! Pure: decides whether a record should reach outbound channels and on which
//! `(channel, target)` pairs, and sanitizes user-visible text before it enters
//! the durable outbox. Shared by the hub notice planner and the store's
//! same-transaction outbox enqueue so both apply one policy.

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
        // The legacy pipeline still handles these during the transition.
        "permission.requested"
        | "question.requested"
        | "turn.failed"
        | "turn.cancelled"
        | "session.title.changed" => false,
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
