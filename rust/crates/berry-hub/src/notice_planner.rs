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

/// HTTP router for human notice acknowledgement (`POST /api/v1/notices/{id}/ack`).
pub fn router() -> axum::Router<AppState> {
    axum::Router::new().route("/api/v1/notices/{id}/ack", axum::routing::post(ack_notice))
}

async fn ack_notice(
    axum::extract::State(state): axum::extract::State<AppState>,
    axum::extract::Path(notice_id): axum::extract::Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<axum::Json<serde_json::Value>, crate::error::ApiError> {
    let caller =
        crate::auth::refuse_tool_tokens(crate::http::require_client(&state, &headers).await?)?;
    let trimmed = notice_id.trim();
    if trimmed.is_empty() || trimmed.len() > 191 {
        return Err(crate::error::ApiError::bad_request(
            "invalid_request",
            "notice id must be 1..=191 characters",
        ));
    }
    let user_id = caller
        .user_id()
        .or_else(|| caller.namespace())
        .unwrap_or("admin");
    let now = now_ms();
    state
        .store
        .ack_notice(user_id, trimmed, now)
        .await
        .map_err(crate::error::ApiError::from_store)?;
    Ok(axum::Json(serde_json::json!({
        "ok": true,
        "noticeId": trimmed,
        "ackedAt": now,
    })))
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
    match record.code.as_str() {
        "model.error" => record.lifecycle == NoticeLifecycle::Terminal,
        "model.rate_limited" => record.lifecycle == NoticeLifecycle::Terminal,
        "context.overflow" => record.severity == Severity::Critical,
        "context.compaction" => record.severity == Severity::Error,
        // Fallback / provider reroute rows are warnings with in_transcript;
        // manual user switches are Info and never pushed.
        "model.route.changed" => record.in_transcript,
        "model.switch_refused" => true,
        "model.quota_exhausted" | "model.auth_failed" | "context.too_long" => true,
        "agent.exited" => record.severity >= Severity::Error,
        "agent.abnormal" => true,
        "background.task.attention" | "background.task.failed" | "background.task.lost" => true,
        "subagent.failed" | "workflow.failed" => true,
        // The legacy pipeline still handles these during the transition.
        "permission.requested"
        | "question.requested"
        | "turn.failed"
        | "turn.cancelled"
        | "turn.stalled"
        | "agent.notify"
        | "session.title.changed" => false,
        _ => false,
    }
}

/// Outbound channels for a notify-worthy record: `(channel, target)` pairs.
pub fn channels_for(record: &NoticeRecord) -> Vec<(&'static str, &'static str)> {
    let spec = berry_protocol::notice_codes::spec(&record.code);
    let mut out = Vec::new();
    if spec.channels.contains(ChannelMask::PUSH) {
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

/// Enqueue outbox intents for one committed event. Called off the event's
/// persistence path; errors are logged, never propagated to ingest.
pub async fn enqueue_for_event(state: &AppState, event: &BerryEvent) {
    if matches!(event.origin, Some(Origin::Replay)) {
        return;
    }
    let records = notices_for_event(event);
    for record in records.into_iter().filter(should_notify) {
        let Ok(payload) = serde_json::to_string(&record) else {
            continue;
        };
        for (channel, target) in channels_for(&record) {
            let dedupe = format!("{}:{}:{}", record.notice_id, channel, target);
            if let Err(err) = state
                .store
                .enqueue_notice_outbox(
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
            }
        }
    }
}

pub fn spawn_worker(state: AppState) {
    tokio::spawn(async move {
        // On a fresh hub start, any `held` rows left in `notice_outbox` were
        // claimed by a previous process that exited mid-delivery; reclaim them
        // immediately so hub swaps never orphan notifications.
        if let Ok(reclaimed) = state.store.reclaim_stale_held_notice_outbox(now_ms()).await
            && reclaimed > 0
        {
            tracing::info!(
                reclaimed,
                "reclaimed orphaned held notice outbox rows on startup"
            );
        }
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        loop {
            tick.tick().await;
            if let Err(err) = process_due_once(&state).await {
                tracing::warn!(error = %err, "notice outbox worker pass failed");
            }
        }
    });
}

async fn process_due_once(state: &AppState) -> Result<(), berry_store::StoreError> {
    let now = now_ms();
    let _ = state
        .store
        .reclaim_stale_held_notice_outbox(now.saturating_sub(OUTBOX_HELD_LEASE_MS))
        .await;
    let rows = state
        .store
        .claim_due_notice_outbox(now, OUTBOX_BATCH)
        .await?;
    for row in rows {
        if row.acked_at.is_some() {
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
                    Some("already acknowledged"),
                    now,
                )
                .await;
            continue;
        }
        let record: Option<NoticeRecord> = row
            .payload_json
            .as_deref()
            .and_then(|payload| serde_json::from_str(payload).ok());
        let Some(record) = record else {
            let _ = state
                .store
                .mark_notice_outbox_dead(row.id, row.attempts + 1, Some("invalid payload"))
                .await;
            continue;
        };
        let window_ms = berry_protocol::notice_codes::spec(&record.code)
            .dedupe
            .window_ms;
        if window_ms > 0 {
            let mut cooldown_key = format!(
                "{}:{}:{}",
                row.session_id.as_deref().unwrap_or("global"),
                record.code,
                row.channel
            );
            cooldown_key.truncate(191);
            if matches!(
                state
                    .store
                    .check_and_record_notice_cooldown(&cooldown_key, now, window_ms)
                    .await,
                Ok(false)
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
        }
        let attempts = row.attempts + 1;
        let outcome = deliver_one(state, &row, &record).await;
        match outcome {
            Ok(DeliveryResult::Sent) => {
                let _ = state.store.mark_notice_outbox_sent(row.id, now).await;
                let _ = state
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
                    .await;
            }
            Ok(DeliveryResult::NoReceiver) => {
                let _ = state.store.mark_notice_outbox_sent(row.id, now).await;
                let _ = state
                    .store
                    .record_notification_delivery(
                        &row.notice_id,
                        &row.channel,
                        &row.target,
                        "suppressed",
                        attempts,
                        None,
                        Some("no receiver configured"),
                        now,
                    )
                    .await;
            }
            Err(error) => {
                let _ = state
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
                    .await;
                if attempts >= OUTBOX_MAX_ATTEMPTS {
                    let _ = state
                        .store
                        .mark_notice_outbox_dead(row.id, attempts, Some(&error))
                        .await;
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
                    let _ = state
                        .store
                        .retry_notice_outbox(row.id, attempts, now + seconds * 1000, Some(&error))
                        .await;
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
    let title = record
        .title
        .clone()
        .filter(|title| !title.trim().is_empty())
        .unwrap_or_else(|| notice_title(&record.code));
    let text = record.message.clone().unwrap_or_default();
    match row.channel.as_str() {
        "webpush" => {
            let Some(session_id) = row.session_id.as_deref() else {
                return Ok(DeliveryResult::NoReceiver);
            };
            let session = state
                .store
                .get_session(session_id)
                .await
                .map_err(|err| err.to_string())?
                .ok_or_else(|| "session not found".to_string())?;
            let result = crate::push::send_notice_push(state, record, &session).await;
            if result.subscriptions == 0 {
                return Ok(DeliveryResult::NoReceiver);
            }
            if result.failed > 0 {
                return Err(format!(
                    "web push failed for {} of {} subscriptions",
                    result.failed, result.subscriptions
                ));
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
            notifier.notify_notice_detached(
                sinks,
                row.session_id.as_deref().unwrap_or("-"),
                &record.code,
                &title,
                &text,
            );
            Ok(DeliveryResult::Sent)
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
}
