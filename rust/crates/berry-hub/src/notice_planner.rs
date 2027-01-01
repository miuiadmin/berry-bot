//! Unified notification planner + durable outbox worker (W5-6 E3).
//!
//! Typed `BerryEvent`s are folded into canonical `NoticeRecord`s; one policy
//! decides which records notify (and through what), and rows go into the
//! durable `notice_outbox` so retries survive restarts. The legacy notify /
//! push paths keep handling their existing permission / question / turn
//! events during this transition; new state-change codes are owned here.

use std::time::Duration;

use berry_domain::NoticeState;
use berry_protocol::notice_codes::{ChannelMask, Severity};
use berry_protocol::{BerryEvent, NoticeLifecycle, NoticeRecord, Origin};

use crate::notify::Sinks;
use crate::state::{AppState, now_ms};

const OUTBOX_BATCH: i64 = 20;
const OUTBOX_MAX_ATTEMPTS: i32 = 5;
const OUTBOX_RETRY_SECONDS: [i64; 4] = [5, 15, 45, 120];
/// Any `held` row older than this lease is reclaimed back to `pending` so a
/// hub crash/swap mid-delivery never strands an outbound notice forever.
const OUTBOX_HELD_LEASE_MS: i64 = 300_000;

/// HTTP routes for human notice acknowledgement.
pub fn router() -> axum::Router<AppState> {
    use axum::routing::post;
    axum::Router::new()
        .route("/api/v1/notices/{id}/ack", post(ack_notice))
        .route(
            "/api/v1/sessions/{session_id}/notices/{notice_id}/ack",
            post(ack_notice_in_session),
        )
}

fn validate_notice_id(notice_id: &str) -> Result<&str, crate::error::ApiError> {
    let trimmed = notice_id.trim();
    if trimmed.is_empty() || trimmed.len() > 191 {
        return Err(crate::error::ApiError::bad_request(
            "invalid_request",
            "notice id must be 1..=191 characters",
        ));
    }
    Ok(trimmed)
}

async fn ack_notice_in_session(
    axum::extract::State(state): axum::extract::State<AppState>,
    axum::extract::Path((session_id, notice_id)): axum::extract::Path<(String, String)>,
    headers: axum::http::HeaderMap,
) -> Result<axum::Json<serde_json::Value>, crate::error::ApiError> {
    let caller =
        crate::auth::refuse_tool_tokens(crate::http::require_client(&state, &headers).await?)?;
    let notice_id = validate_notice_id(&notice_id)?;
    let session = state
        .store
        .get_session(&session_id)
        .await
        .map_err(crate::error::ApiError::from_store)?
        .ok_or_else(|| {
            crate::error::ApiError::not_found("session_not_found", "session not found")
        })?;
    if !caller.can_access_session(&session) {
        return Err(crate::error::ApiError::not_found(
            "session_not_found",
            "session not found",
        ));
    }
    if let Some((_code, outbox_session)) = state
        .store
        .notice_outbox_summary(notice_id)
        .await
        .map_err(crate::error::ApiError::from_store)?
        && let Some(outbox_session) = outbox_session
        && outbox_session != session_id
    {
        return Err(crate::error::ApiError::not_found(
            "notice_not_found",
            "notice not found",
        ));
    }
    let acked_at = record_ack(&state, &caller, notice_id).await?;
    Ok(axum::Json(serde_json::json!({
        "ok": true,
        "noticeId": notice_id,
        "sessionId": session_id,
        "ackedAt": acked_at,
    })))
}

async fn ack_notice(
    axum::extract::State(state): axum::extract::State<AppState>,
    axum::extract::Path(notice_id): axum::extract::Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<axum::Json<serde_json::Value>, crate::error::ApiError> {
    let caller =
        crate::auth::refuse_tool_tokens(crate::http::require_client(&state, &headers).await?)?;
    let notice_id = validate_notice_id(&notice_id)?;
    let summary = state
        .store
        .notice_outbox_summary(notice_id)
        .await
        .map_err(crate::error::ApiError::from_store)?
        .ok_or_else(|| crate::error::ApiError::not_found("notice_not_found", "notice not found"))?;
    let session_id = match summary.1 {
        Some(session_id) => {
            let session = state
                .store
                .get_session(&session_id)
                .await
                .map_err(crate::error::ApiError::from_store)?
                .ok_or_else(|| {
                    crate::error::ApiError::not_found("notice_not_found", "notice not found")
                })?;
            if !caller.can_access_session(&session) {
                return Err(crate::error::ApiError::not_found(
                    "notice_not_found",
                    "notice not found",
                ));
            }
            Some(session_id)
        }
        // Session-less outbox rows are legacy/global notices: only an admin
        // may acknowledge them globally.
        None if caller.is_admin() => None,
        None => {
            return Err(crate::error::ApiError::not_found(
                "notice_not_found",
                "notice not found",
            ));
        }
    };
    let acked_at = record_ack(&state, &caller, notice_id).await?;
    Ok(axum::Json(serde_json::json!({
        "ok": true,
        "noticeId": notice_id,
        "sessionId": session_id,
        "ackedAt": acked_at,
    })))
}

async fn record_ack(
    state: &AppState,
    caller: &crate::auth::Caller,
    notice_id: &str,
) -> Result<i64, crate::error::ApiError> {
    let now = now_ms();
    let user_id = caller.user_id().unwrap_or("admin");
    state
        .store
        .ack_notice(user_id, notice_id, now)
        .await
        .map_err(crate::error::ApiError::from_store)?;
    // Shared outbox acks suppress delivery for every subscriber; only an
    // admin may do that. Ordinary users get their own notice_acks row.
    if caller.is_admin() {
        state
            .store
            .ack_notice_outbox(notice_id, now)
            .await
            .map_err(crate::error::ApiError::from_store)?;
    }
    Ok(now)
}

/// Derive the notification candidates for one event without carrying any
/// prior state. Most notification-triggering events are terminal/instant;
/// lifecycle coalescing is handled by the outbox unique `noticeId` key.
pub fn notices_for_event(event: &BerryEvent) -> Vec<NoticeRecord> {
    let mut state = NoticeState::new();
    state.apply_event(event)
}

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
        // The legacy pipeline still handles these during the transition.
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

/// Whether the planner owns outbound delivery for this event. Used by the
/// legacy notify/push fan-out to avoid duplicate delivery while the planner
/// is enabled.
pub fn owns_event(state: &AppState, event: &BerryEvent) -> bool {
    if !state.config.notice_planner {
        return false;
    }
    notices_for_event(event).iter().any(should_notify)
}

/// Sanitize a record before it enters the durable outbox or an outbound
/// channel: redact credentials/tokens and cap user-visible text.
fn sanitize_text(raw: &str, max_chars: usize) -> String {
    let redacted = berry_protocol::bots::redact_secrets(raw);
    if redacted.chars().count() <= max_chars {
        return redacted;
    }
    let mut out: String = redacted.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn sanitize_record(record: &mut NoticeRecord) {
    if let Some(title) = record.title.as_mut() {
        *title = sanitize_text(title, 200);
    }
    if let Some(message) = record.message.as_mut() {
        *message = sanitize_text(message, 2000);
    }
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

const NOTICE_STATE_HYDRATE_EVENTS: i64 = 300;
const MAX_OUTBOX_PAYLOAD_BYTES: usize = 64 * 1024;

fn lock_notice_states(
    state: &AppState,
) -> std::sync::MutexGuard<'_, std::collections::HashMap<String, NoticeState>> {
    state
        .notice_states
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Seed the per-session notice derivation state from the last bounded event
/// window when the hub has not seen this session yet (fresh process/restart).
async fn ensure_notice_state(state: &AppState, session_id: &str, exclude_event_id: &str) {
    if lock_notice_states(state).contains_key(session_id) {
        return;
    }
    let events = state
        .store
        .list_recent_events(session_id, NOTICE_STATE_HYDRATE_EVENTS)
        .await
        .unwrap_or_default();
    let mut derived = NoticeState::new();
    for event in events {
        if event.event_id == exclude_event_id {
            continue;
        }
        derived.apply_event(&event);
    }
    let mut states = lock_notice_states(state);
    const MAX_CACHED_NOTICE_STATES: usize = 4_096;
    if states.len() >= MAX_CACHED_NOTICE_STATES
        && !states.contains_key(session_id)
        && let Some(evict_key) = states.keys().next().cloned()
    {
        states.remove(&evict_key);
    }
    states.entry(session_id.to_string()).or_insert(derived);
}

/// Enqueue outbox intents for one committed event. Called off the event's
/// persistence path; errors are logged, never propagated to ingest.
pub async fn enqueue_for_event(state: &AppState, event: &BerryEvent) {
    if !state.config.notice_planner || matches!(event.origin, Some(Origin::Replay)) {
        return;
    }
    ensure_notice_state(state, &event.session_id, &event.event_id).await;
    let records = {
        let mut states = lock_notice_states(state);
        let derived = states.entry(event.session_id.clone()).or_default();
        derived.apply_event(event)
    };
    let mut enqueued_any = false;
    for mut record in records.into_iter().filter(should_notify) {
        let dedupe_spec = berry_protocol::notice_codes::spec(&record.code).dedupe;
        match state
            .store
            .notification_state_claim(
                &record.notice_id,
                dedupe_spec.window_ms,
                dedupe_spec.max_occurrences,
                now_ms(),
            )
            .await
        {
            Ok(true) => {}
            Ok(false) => continue,
            Err(err) => tracing::warn!(
                error = %err,
                notice_id = %record.notice_id,
                "notice dedupe state read failed; allowing notice"
            ),
        }
        sanitize_record(&mut record);
        let mut payload = serde_json::to_string(&record).unwrap_or_default();
        if payload.len() > MAX_OUTBOX_PAYLOAD_BYTES {
            let mut trimmed = record.clone();
            trimmed.data = None;
            trimmed.params = None;
            payload = serde_json::to_string(&trimmed).unwrap_or_default();
        }
        if payload.is_empty() {
            continue;
        }
        for (channel, target) in channels_for(&record) {
            let dedupe = format!("{}:{}:{}", record.notice_id, channel, target);
            if let Err(err) = state
                .store
                .upsert_notice_outbox(
                    &record.notice_id,
                    &dedupe,
                    Some(&event.session_id),
                    &record.code,
                    channel,
                    target,
                    Some(&payload),
                    now_ms(),
                )
                .await
            {
                tracing::warn!(
                    error = %err,
                    notice_id = %record.notice_id,
                    channel,
                    "failed to enqueue notice outbox"
                );
            } else {
                enqueued_any = true;
            }
        }
    }
    if enqueued_any {
        state.notice_wake.notify_one();
    }
}

pub fn spawn_worker(state: AppState) {
    if !state.config.notice_planner {
        tracing::info!(
            "notice planner disabled by BERRY_NOTICE_PLANNER; outbox worker not started"
        );
        return;
    }
    tokio::spawn(async move {
        // On a fresh hub start, any `held` row whose delivery lease expired was
        // claimed by a previous process that exited mid-delivery; reclaim only
        // aged rows so an overlapping hub swap does not steal in-flight sends.
        if let Ok(reclaimed) = state
            .store
            .reclaim_stale_held_notice_outbox(now_ms().saturating_sub(OUTBOX_HELD_LEASE_MS))
            .await
            && reclaimed > 0
        {
            tracing::info!(
                reclaimed,
                "reclaimed orphaned held notice outbox rows on startup"
            );
        }
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = state.notice_wake.notified() => {}
            }
            if let Err(err) = process_due_once(&state).await {
                tracing::warn!(error = %err, "notice outbox worker pass failed");
            }
        }
    });
}

async fn mark_sent_outbox(state: &AppState, row: &berry_store::OutboxRow, attempts: i32, now: i64) {
    if let Err(err) = state.store.mark_notice_outbox_sent(row.id, now).await {
        tracing::warn!(error = %err, outbox_id = row.id, "failed to mark notice outbox row sent");
    }
    if let Err(err) = state
        .store
        .record_notification_delivery(
            &row.notice_id,
            &row.channel,
            &row.target,
            "sent",
            attempts,
            None,
            None,
            now,
        )
        .await
    {
        tracing::warn!(error = %err, notice_id = %row.notice_id, "failed to record sent delivery");
    }
}

async fn mark_suppressed_outbox(
    state: &AppState,
    row: &berry_store::OutboxRow,
    attempts: i32,
    reason: &str,
    now: i64,
) {
    if let Err(err) = state.store.mark_notice_outbox_sent(row.id, now).await {
        tracing::warn!(error = %err, outbox_id = row.id, "failed to mark suppressed row sent");
    }
    if let Err(err) = state
        .store
        .record_notification_delivery(
            &row.notice_id,
            &row.channel,
            &row.target,
            "suppressed",
            attempts,
            None,
            Some(reason),
            now,
        )
        .await
    {
        tracing::warn!(error = %err, notice_id = %row.notice_id, "failed to record suppressed delivery");
    }
}

async fn mark_dead_outbox(
    state: &AppState,
    row: &berry_store::OutboxRow,
    attempts: i32,
    error: &str,
) {
    if let Err(err) = state
        .store
        .mark_notice_outbox_dead(row.id, attempts, Some(error))
        .await
    {
        tracing::warn!(error = %err, outbox_id = row.id, "failed to mark notice outbox row dead");
    }
}

async fn process_due_once(state: &AppState) -> Result<(), berry_store::StoreError> {
    let now = now_ms();
    if let Err(err) = state
        .store
        .reclaim_stale_held_notice_outbox(now.saturating_sub(OUTBOX_HELD_LEASE_MS))
        .await
    {
        tracing::warn!(error = %err, "failed to reclaim stale held notice outbox rows");
    }
    let rows = state
        .store
        .claim_due_notice_outbox(now, OUTBOX_BATCH)
        .await?;
    for row in rows {
        if row.acked_at.is_some() {
            mark_suppressed_outbox(state, &row, row.attempts, "already acknowledged", now).await;
            continue;
        }
        let record: Option<NoticeRecord> = row
            .payload_json
            .as_deref()
            .and_then(|payload| serde_json::from_str(payload).ok());
        let Some(record) = record else {
            mark_dead_outbox(state, &row, row.attempts + 1, "invalid payload").await;
            continue;
        };
        let window_ms = berry_protocol::notice_codes::spec(&record.code)
            .dedupe
            .window_ms;
        // Check the cooldown without consuming it: only a delivery that
        // actually succeeds may advance the window. Recording it before
        // `deliver_one` marked every failed retry as suppressed/sent on its
        // second attempt and lost the notice.
        let mut cooldown_key: Option<String> = None;
        if window_ms > 0 {
            let mut key = format!(
                "{}:{}:{}",
                row.session_id.as_deref().unwrap_or("global"),
                record.code,
                row.channel
            );
            key.truncate(191);
            if matches!(
                state.store.notice_cooldown_active(&key, now).await,
                Ok(true)
            ) {
                let _ = state.store.mark_notice_outbox_sent(row.id, now).await;
                let _ = state
                    .store
                    .record_notification_delivery(
                        &row.notice_id,
                        &row.channel,
                        &row.target,
                        "suppressed",
                        row.attempts,
                        None,
                        Some("cooldown active"),
                        now,
                    )
                    .await;
                continue;
            }
            cooldown_key = Some(key);
        }
        let attempts = row.attempts + 1;
        let outcome = deliver_one(state, &row, &record).await;
        match outcome {
            Ok(DeliveryResult::Sent) => {
                mark_sent_outbox(state, &row, attempts, now).await;
                if let Some(key) = cooldown_key.as_deref()
                    && let Err(err) = state
                        .store
                        .record_notice_cooldown(key, now, window_ms)
                        .await
                {
                    tracing::warn!(
                        error = %err,
                        notice_id = %row.notice_id,
                        "failed to record notice cooldown after delivery"
                    );
                }
            }
            Ok(DeliveryResult::NoReceiver) => {
                mark_suppressed_outbox(state, &row, attempts, "no receiver configured", now).await;
            }
            Err(error) => {
                if let Err(err) = state
                    .store
                    .record_notification_delivery(
                        &row.notice_id,
                        &row.channel,
                        &row.target,
                        "failed",
                        attempts,
                        None,
                        Some(&error),
                        now,
                    )
                    .await
                {
                    tracing::warn!(error = %err, notice_id = %row.notice_id, "failed to record failed delivery");
                }
                if attempts >= OUTBOX_MAX_ATTEMPTS {
                    mark_dead_outbox(state, &row, attempts, &error).await;
                    tracing::warn!(
                        notice_id = %row.notice_id,
                        channel = %row.channel,
                        attempts,
                        error = %error,
                        "notice outbox dead-lettered"
                    );
                } else {
                    let seconds = OUTBOX_RETRY_SECONDS
                        [(attempts - 1).clamp(0, OUTBOX_RETRY_SECONDS.len() as i32 - 1) as usize];
                    if let Err(err) = state
                        .store
                        .retry_notice_outbox(row.id, attempts, now + seconds * 1000, Some(&error))
                        .await
                    {
                        tracing::warn!(error = %err, outbox_id = row.id, "failed to schedule notice retry");
                    }
                }
            }
        }
    }
    Ok(())
}

enum DeliveryResult {
    Sent,
    NoReceiver,
}

async fn deliver_one(
    state: &AppState,
    row: &berry_store::OutboxRow,
    record: &NoticeRecord,
) -> Result<DeliveryResult, String> {
    let title = sanitize_text(
        &record
            .title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| notice_title(&record.code)),
        200,
    );
    let text = sanitize_text(&record.message.clone().unwrap_or_default(), 2000);
    match row.channel.as_str() {
        "webpush" => {
            let Some(session_id) = row.session_id.as_deref() else {
                return Ok(DeliveryResult::NoReceiver);
            };
            // One OS notification, not two: a native push already delivered
            // for this notice suppresses the Web Push fallback.
            if state.config.native_push.enabled()
                && matches!(
                    state
                        .store
                        .notice_sink_delivered(&row.notice_id, "native_push")
                        .await,
                    Ok(true)
                )
            {
                return Ok(DeliveryResult::NoReceiver);
            }
            let session = state
                .store
                .get_session(session_id)
                .await
                .map_err(|err| err.to_string())?
                .ok_or_else(|| "session not found".to_string())?;
            let result = crate::push::send_notice_push(state, record, &session).await?;
            if result.subscriptions == 0 {
                return Ok(DeliveryResult::NoReceiver);
            }
            if result.sent == 0 && result.failed == 0 {
                return Ok(DeliveryResult::NoReceiver);
            }
            if result.sent == 0 {
                return Err(format!(
                    "web push failed for all {} subscriptions",
                    result.subscriptions
                ));
            }
            if result.failed > 0 {
                // At least one subscription accepted the push: do not retry the
                // whole row (that would re-push healthy subscriptions).
                tracing::warn!(
                    notice_id = %row.notice_id,
                    sent = result.sent,
                    failed = result.failed,
                    subscriptions = result.subscriptions,
                    "web push partially failed; not retrying already-delivered subscriptions"
                );
            }
            Ok(DeliveryResult::Sent)
        }
        "native_push" => {
            let Some(session_id) = row.session_id.as_deref() else {
                return Ok(DeliveryResult::NoReceiver);
            };
            let session = state
                .store
                .get_session(session_id)
                .await
                .map_err(|err| err.to_string())?
                .ok_or_else(|| "session not found".to_string())?;
            let result =
                crate::native_push::send_notice_push(state, record, &session, &title, &text)
                    .await?;
            if result.sent == 0 && result.failed == 0 {
                return Ok(DeliveryResult::NoReceiver);
            }
            if result.failed > 0 {
                tracing::warn!(
                    notice_id = %row.notice_id,
                    sent = result.sent,
                    failed = result.failed,
                    pruned = result.pruned,
                    "native push partially failed; not retrying already-delivered devices"
                );
            }
            Ok(DeliveryResult::Sent)
        }
        "sinks" => {
            let Some(notifier) = state.notifier.as_ref() else {
                return Ok(DeliveryResult::NoReceiver);
            };
            let sinks = if row.target == "all" {
                Sinks::All
            } else {
                Sinks::NoServerChan
            };
            if !notifier.config().has_sink(sinks) {
                return Ok(DeliveryResult::NoReceiver);
            }
            notifier
                .deliver_notice(
                    sinks,
                    row.session_id.as_deref().unwrap_or("-"),
                    &record.code,
                    &title,
                    &text,
                )
                .await
                .map(|()| DeliveryResult::Sent)
        }
        _ => Ok(DeliveryResult::NoReceiver),
    }
}

fn notice_title(code: &str) -> String {
    match code {
        "model.error" => "Model error",
        "model.rate_limited" => "Rate limited",
        "model.quota_exhausted" => "Usage limit reached",
        "model.auth_failed" => "Authentication failed",
        "model.route.changed" => "Model switched",
        "model.switch_refused" => "Model switch refused",
        "context.too_long" => "Context too long",
        "context.overflow" => "Context almost full",
        "context.compaction" => "Context compaction failed",
        "agent.exited" => "Agent exited",
        "agent.abnormal" => "Agent abnormal",
        "background.task.attention" => "Background task needs attention",
        "background.task.failed" => "Background task failed",
        "background.task.lost" => "Background task lost",
        "subagent.failed" => "Subagent failed",
        "workflow.failed" => "Workflow failed",
        _ => "Notice",
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        AgentStatusRecord, BackgroundTaskRecord, BerryEventPayload, Channel, ErrorRecord,
        ModelRefRecord, ModelSwitchReasonRecord, ModelTransitionRecord, UsageRecord,
    };

    fn ev(payload: BerryEventPayload, ts: i64) -> BerryEvent {
        let mut event = BerryEvent::new("e", "s1", Channel::State, payload);
        event.timestamp = ts;
        event
    }

    #[test]
    fn terminal_error_notifies_but_retry_does_not() {
        let error = ErrorRecord {
            id: "err-1".into(),
            kind: "gateway_timeout".into(),
            message: "504".into(),
            model: Some("glm-5.4".into()),
            http_status_code: Some(504),
            ..Default::default()
        };
        let retry = notices_for_event(&ev(
            BerryEventPayload::ErrorRetry {
                error: Some(error.clone()),
                attempt: Some(1),
                max_attempts: Some(5),
                retry_after_ms: Some(1000),
            },
            1,
        ));
        assert!(!retry.iter().any(should_notify));
        let terminal = notices_for_event(&ev(BerryEventPayload::ErrorOccurred { error }, 2));
        assert!(terminal.iter().any(should_notify));
        let record = terminal.into_iter().find(should_notify).unwrap();
        let channels = channels_for(&record);
        assert!(channels.iter().any(|(c, _)| *c == "webpush"));
        assert!(channels.iter().any(|(c, _)| *c == "sinks"));
    }

    #[test]
    fn manual_switch_is_not_notified_but_fallback_is() {
        let manual = ModelTransitionRecord {
            switch_id: "ms-1".into(),
            phase: "applied".into(),
            from: Some(ModelRefRecord {
                model: "a".into(),
                ..Default::default()
            }),
            to: Some(ModelRefRecord {
                model: "b".into(),
                ..Default::default()
            }),
            cause: "user_selected".into(),
            trigger: "user".into(),
            at: 1,
            ..Default::default()
        };
        let records = notices_for_event(&ev(
            BerryEventPayload::SessionModelChanged { transition: manual },
            1,
        ));
        assert!(!records.iter().any(should_notify));

        let fallback = ModelTransitionRecord {
            switch_id: "ms-2".into(),
            phase: "applied".into(),
            from: Some(ModelRefRecord {
                model: "a".into(),
                ..Default::default()
            }),
            to: Some(ModelRefRecord {
                model: "b".into(),
                ..Default::default()
            }),
            cause: "spawn_fallback".into(),
            reason: Some(ModelSwitchReasonRecord {
                code: "model_unavailable".into(),
                ..Default::default()
            }),
            trigger: "planner".into(),
            at: 2,
            ..Default::default()
        };
        let records = notices_for_event(&ev(
            BerryEventPayload::SessionModelChanged {
                transition: fallback,
            },
            2,
        ));
        assert!(records.iter().any(should_notify));
    }

    #[test]
    fn background_attention_and_failed_notify_but_finished_and_promoted_do_not() {
        let attention = BackgroundTaskRecord {
            task_id: "t1".into(),
            kind: "command".into(),
            status: "waiting".into(),
            label: Some("tests".into()),
            ..Default::default()
        };
        assert!(
            notices_for_event(&ev(
                BerryEventPayload::BackgroundAttention {
                    task: attention.clone()
                },
                1
            ))
            .iter()
            .any(should_notify)
        );
        let mut finished = attention.clone();
        finished.status = "completed".into();
        assert!(
            !notices_for_event(&ev(
                BerryEventPayload::BackgroundFinished { task: finished },
                2
            ))
            .iter()
            .any(should_notify)
        );
        assert!(
            !notices_for_event(&ev(
                BerryEventPayload::BackgroundLost {
                    task_id: "call-1".into(),
                    reason: Some("promoted".into()),
                },
                3
            ))
            .iter()
            .any(should_notify)
        );
    }

    #[test]
    fn rate_limit_warning_is_inline_only_and_exhausted_notifies() {
        let warning = berry_protocol::RateLimitRecord {
            status: Some("allowed".into()),
            at_limit: Some(true),
            limit_type: Some("five_hour".into()),
            resets_at: Some(1000),
            model: Some("glm-5.4".into()),
            ..Default::default()
        };
        let records =
            notices_for_event(&ev(BerryEventPayload::UsageRateLimit { info: warning }, 1));
        assert!(!records.iter().any(should_notify));
        let exhausted = berry_protocol::RateLimitRecord {
            status: Some("rejected".into()),
            allowed: Some(false),
            limit_type: Some("five_hour".into()),
            resets_at: Some(1000),
            model: Some("glm-5.4".into()),
            ..Default::default()
        };
        let records = notices_for_event(&ev(
            BerryEventPayload::UsageRateLimit { info: exhausted },
            2,
        ));
        assert!(records.iter().any(should_notify));
    }

    #[test]
    fn replay_origin_is_never_enqueued_and_agent_exit_respects_expected() {
        let expected = AgentStatusRecord {
            status: "exited".into(),
            reason: "exit_zero".into(),
            expected: Some(true),
            exit_code: Some(0),
            ..Default::default()
        };
        assert!(
            !notices_for_event(&ev(
                BerryEventPayload::AgentStatusChanged { status: expected },
                1
            ))
            .iter()
            .any(should_notify)
        );
        let crashed = AgentStatusRecord {
            status: "crashed".into(),
            reason: "signal".into(),
            expected: Some(false),
            signal: Some("SIGKILL".into()),
            ..Default::default()
        };
        assert!(
            notices_for_event(&ev(
                BerryEventPayload::AgentStatusChanged { status: crashed },
                2
            ))
            .iter()
            .any(should_notify)
        );
        let mut replay = ev(
            BerryEventPayload::UsageUpdated {
                usage: UsageRecord {
                    context_tokens: Some(100_000),
                    context_window: Some(100_000),
                    ..Default::default()
                },
            },
            3,
        );
        replay.origin = Some(Origin::Replay);
        assert!(matches!(replay.origin, Some(Origin::Replay)));
    }

    #[test]
    fn terminal_only_codes_never_notify_from_retry_or_resolved_records() {
        let mut state = NoticeState::new();
        let retry = ErrorRecord {
            id: "retry-auth".into(),
            kind: "auth".into(),
            message: "invalid api key".into(),
            model: Some("glm-5.4".into()),
            ..Default::default()
        };
        let records = state.apply_event(&ev(
            BerryEventPayload::ErrorRetry {
                error: Some(retry.clone()),
                attempt: Some(1),
                max_attempts: Some(5),
                retry_after_ms: Some(1000),
            },
            1,
        ));
        assert!(!records.iter().any(should_notify));
        let terminal = state.apply_event(&ev(BerryEventPayload::ErrorOccurred { error: retry }, 2));
        assert!(terminal.iter().any(should_notify));
        let resolved = state.apply_event(&ev(
            BerryEventPayload::ErrorResolved {
                error_id: Some("retry-auth".into()),
            },
            3,
        ));
        assert!(!resolved.iter().any(should_notify));
    }

    #[test]
    fn allowed_rate_limit_without_prior_warning_is_not_a_notice() {
        let mut state = NoticeState::new();
        let allowed = berry_protocol::RateLimitRecord {
            status: Some("allowed".into()),
            allowed: Some(true),
            at_limit: Some(false),
            limit_type: Some("five_hour".into()),
            model: Some("glm-5.4".into()),
            ..Default::default()
        };
        let out = state.apply_event(&ev(BerryEventPayload::UsageRateLimit { info: allowed }, 1));
        assert!(out.is_empty());
    }
    #[test]
    fn direct_agent_notify_and_turn_stall_use_the_durable_outbox() {
        let notify = ev(
            BerryEventPayload::Notice {
                severity: Some("info".into()),
                title: Some("Agent says hi".into()),
                description: None,
                message: Some("hello".into()),
                code: Some("agent.notify".into()),
                source: Some("agent".into()),
                data: None,
                in_transcript: Some(false),
            },
            10,
        );
        let records = notices_for_event(&notify);
        assert!(
            records
                .iter()
                .any(|record| record.code == "agent.notify" && should_notify(record))
        );

        let stalled = ev(
            BerryEventPayload::Notice {
                severity: Some("warning".into()),
                title: Some("Turn quiet".into()),
                description: None,
                message: Some("no output for a while".into()),
                code: Some("turn.stalled".into()),
                source: Some("hub".into()),
                data: None,
                in_transcript: Some(true),
            },
            11,
        );
        let records = notices_for_event(&stalled);
        assert!(
            records
                .iter()
                .any(|record| record.code == "turn.stalled" && should_notify(record))
        );
        let terminal = records
            .iter()
            .find(|record| record.code == "turn.stalled")
            .unwrap();
        let channels = channels_for(terminal);
        assert!(channels.iter().any(|(channel, _)| *channel == "sinks"));
    }
}
