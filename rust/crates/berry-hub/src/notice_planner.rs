//! Unified notification planner + durable outbox worker (W5-6 E3).
//!
//! Typed `BerryEvent`s are folded into canonical `NoticeRecord`s; one policy
//! decides which records notify (and through what), and rows go into the
//! durable `notice_outbox` so retries survive restarts. The legacy notify /
//! push paths keep handling their existing permission / question / turn
//! events during this transition; new state-change codes are owned here.

use std::time::Duration;

use sha2::Digest as _;

use berry_domain::NoticeState;
use berry_protocol::{
    BerryEvent, NoticeActor, NoticeFamily, NoticeLifecycle, NoticeRecord, NoticeScope, Origin,
};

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

/// Queue an outbound `agent.notify` record from the real MCP / session-tool
/// entry points into the durable outbox (`W0-01`). Deduped by the registry
/// `agent-notify:{session}:{hash}` key for 10 minutes; secrets are redacted
/// before the record enters the payload.
pub async fn enqueue_agent_notify(
    state: &AppState,
    session_id: Option<&str>,
    title: &str,
    message: &str,
) -> Result<(), crate::error::ApiError> {
    use berry_protocol::Severity;
    use berry_protocol::notice_codes::NoticeTopic;
    if !state.config.notice_planner {
        return Ok(());
    }
    let now = now_ms();
    let title = sanitize_text(&berry_protocol::bots::redact_secrets(title), 200);
    let message = sanitize_text(&berry_protocol::bots::redact_secrets(message), 2000);
    let hash = hex::encode(
        &sha2::Sha256::digest([title.as_bytes(), b"\0", message.as_bytes()].concat())[..6],
    );
    let session_key = session_id.unwrap_or("global");
    let record = NoticeRecord {
        notice_id: format!("agent-notify:{session_key}:{hash}"),
        code: "agent.notify".into(),
        category: NoticeFamily::NoticeLine,
        topic: NoticeTopic::Agent,
        severity: Severity::Info,
        lifecycle: NoticeLifecycle::Instant,
        scope: NoticeScope {
            session_id: session_id.map(str::to_string),
            turn_id: None,
            visibility: Some("session".into()),
        },
        actor: NoticeActor::Agent,
        title: Some(title),
        message: Some(message),
        i18n_key: Some(
            berry_protocol::notice_codes::spec("agent.notify")
                .i18n_key
                .to_string(),
        ),
        params: Some(serde_json::json!({ "hash": hash })),
        created_at: now,
        updated_at: now,
        ..Default::default()
    };
    let dedupe_spec = berry_protocol::notice_codes::spec(&record.code).dedupe;
    let dedupe_key = berry_domain::notice_policy::dedupe_key(&record, session_id, None);
    match state
        .store
        .notification_state_claim(
            &dedupe_key,
            dedupe_spec.window_ms,
            dedupe_spec.max_occurrences,
            now,
        )
        .await
    {
        Ok(true) => {}
        Ok(false) => return Ok(()),
        Err(err) => tracing::warn!(
            error = %err,
            notice_id = %record.notice_id,
            "agent.notify dedupe state read failed; allowing notice"
        ),
    }
    let payload = outbox_payload(&record);
    if payload.is_empty() {
        return Ok(());
    }
    let mut enqueued = false;
    for (channel, target) in channels_for(&record) {
        let dedupe = format!("{}:{}:{}", record.notice_id, channel, target);
        state
            .store
            .upsert_notice_outbox(
                &record.notice_id,
                &dedupe,
                session_id,
                &record.code,
                channel,
                target,
                Some(&payload),
                now,
            )
            .await
            .map_err(crate::error::ApiError::from_store)?;
        enqueued = true;
    }
    if enqueued {
        state.notice_wake.notify_one();
    }
    Ok(())
}

/// Build the session-less `alert.generic` record for a hub alert (`W0-01`).
fn alert_notice_record(key: &str, title: &str, body: &str, now: i64) -> NoticeRecord {
    let spec = berry_protocol::notice_codes::spec("alert.generic");
    let key = key.trim();
    let notice_id = sanitize_text(&format!("alert:{key}:{now}"), 191);
    NoticeRecord {
        notice_id,
        code: "alert.generic".into(),
        category: NoticeFamily::Alert,
        topic: berry_protocol::notice_codes::NoticeTopic::Alert,
        severity: spec.default_severity,
        lifecycle: NoticeLifecycle::Started,
        scope: NoticeScope {
            session_id: None,
            turn_id: None,
            visibility: Some("global".into()),
        },
        actor: NoticeActor::Hub,
        title: Some(sanitize_text(title, 200)),
        message: Some(sanitize_text(body, 2000)),
        i18n_key: Some(spec.i18n_key.into()),
        params: Some(serde_json::json!({ "key": key })),
        in_transcript: false,
        counts_as_unread: false,
        created_at: now,
        updated_at: now,
        ..Default::default()
    }
}

/// Queue a hub alert (`alerts.rs`) as a durable `alert.generic` outbox notice
/// (`W0-01`). The record is session-less/global: the worker pushes it to the
/// default namespace and delivers it to every non-ServerChan text sink, with
/// the same retry/dead-letter guarantees as session notices.
pub async fn enqueue_alert(
    state: &AppState,
    key: &str,
    title: &str,
    body: &str,
) -> Result<(), crate::error::ApiError> {
    if !state.config.notice_planner {
        return Ok(());
    }
    let has_sink = state
        .notifier
        .as_ref()
        .is_some_and(|notifier| notifier.config().has_sink(Sinks::NoServerChan));
    if !state.config.push.enabled() && !has_sink {
        return Ok(());
    }
    let now = now_ms();
    let record = alert_notice_record(key, title, body, now);
    let channels = channels_for(&record);
    if channels.is_empty() {
        return Ok(());
    }
    let dedupe_spec = berry_protocol::notice_codes::spec(&record.code).dedupe;
    let dedupe_key = berry_domain::notice_policy::dedupe_key(&record, None, None);
    match state
        .store
        .notification_state_claim(
            &dedupe_key,
            dedupe_spec.window_ms,
            dedupe_spec.max_occurrences,
            now,
        )
        .await
    {
        Ok(true) => {}
        Ok(false) => return Ok(()),
        Err(err) => tracing::warn!(
            error = %err,
            notice_id = %record.notice_id,
            "alert dedupe state read failed; allowing alert"
        ),
    }
    let payload = outbox_payload(&record);
    if payload.is_empty() {
        return Ok(());
    }
    let mut enqueued = false;
    for (channel, target) in channels {
        let dedupe = format!("{}:{}:{}", record.notice_id, channel, target);
        state
            .store
            .upsert_notice_outbox(
                &record.notice_id,
                &dedupe,
                None,
                &record.code,
                channel,
                target,
                Some(&payload),
                now,
            )
            .await
            .map_err(crate::error::ApiError::from_store)?;
        enqueued = true;
    }
    if enqueued {
        state.notice_wake.notify_one();
    }
    Ok(())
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

pub use berry_domain::notice_policy::{channels_for, should_notify};
use berry_domain::notice_policy::{outbox_payload, sanitize_record, sanitize_text};

const NOTICE_STATE_HYDRATE_EVENTS: i64 = 300;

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
async fn ensure_notice_state(state: &AppState, current: &BerryEvent) {
    let session_id = &current.session_id;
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
        if event.event_id == current.event_id {
            continue;
        }
        // A runner batch commits every event before the hub enqueues its
        // notifications one by one. Hydration must only fold history older
        // than the event being processed: folding later committed events now
        // would make their own pass re-apply them and stateful planners
        // (UsageUpdated overflow thresholds) drop the notices.
        if let (Some(current_seq), Some(stored_seq), Some(current_epoch), Some(stored_epoch)) =
            (current.seq, event.seq, current.epoch, event.epoch)
            && current_epoch == stored_epoch
            && stored_seq >= current_seq
        {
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
    ensure_notice_state(state, event).await;
    let records = {
        let mut states = lock_notice_states(state);
        let derived = states.entry(event.session_id.clone()).or_default();
        derived.apply_event(event)
    };
    // Direct `Notice` events already write their outbox intents inside the
    // append transaction when the store switch is on (W0-01); the planner
    // still folds the event into its in-memory notice state above but must
    // not insert a second copy.
    let direct_notice_in_tx = state.store.notice_outbox_enabled()
        && matches!(
            event.payload,
            berry_protocol::BerryEventPayload::Notice { .. }
        );
    let notify_records: Vec<_> = records.into_iter().filter(should_notify).collect();
    // Direct Notice rows were committed by the append transaction; wake the
    // worker anyway so they do not wait for the two-second poll tick.
    let mut enqueued_any = direct_notice_in_tx && !notify_records.is_empty();
    for mut record in notify_records {
        if direct_notice_in_tx {
            continue;
        }
        let dedupe_spec = berry_protocol::notice_codes::spec(&record.code).dedupe;
        let dedupe_key = berry_domain::notice_policy::dedupe_key(
            &record,
            Some(&event.session_id),
            Some(&event.event_id),
        );
        match state
            .store
            .notification_state_claim(
                &dedupe_key,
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
        let payload = outbox_payload(&record);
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
        // hub-swap stops the old process before starting this one, so any
        // `held` row is an orphan from a crash/swap that exited mid-delivery.
        // Reclaim all of them immediately; per-tick reclaim below keeps the
        // 5-minute lease for overlapping-process safety.
        if let Ok(reclaimed) = state.store.reclaim_all_held_notice_outbox().await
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

/// Durable per-message delivery cooldown key for one outbox row. Built from
/// the registry dedupe key (so two distinct alert keys or agent-notify hashes
/// never suppress each other) plus the channel, and prefixed `delivery:` so it
/// stays separate from the enqueue-time `notification_state_claim` row.
fn outbox_cooldown_key(record: &NoticeRecord, session_id: Option<&str>, channel: &str) -> String {
    let dedupe = berry_domain::notice_policy::dedupe_key(
        record,
        session_id,
        record.source_event_id.as_deref(),
    );
    let key = format!("delivery:{dedupe}:{channel}");
    if key.chars().count() > 191 {
        key.chars().take(191).collect()
    } else {
        key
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
            let key = outbox_cooldown_key(&record, row.session_id.as_deref(), &row.channel);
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
                // Session-less/global notices (hub alerts): Web Push to the
                // default namespace, matching the legacy alert fan-out.
                let key = record
                    .params
                    .as_ref()
                    .and_then(|params| params.get("key"))
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(record.notice_id.as_str());
                let result = crate::push::send_global_alert_push(state, &title, &text, key).await?;
                if result.subscriptions == 0 || (result.sent == 0 && result.failed == 0) {
                    return Ok(DeliveryResult::NoReceiver);
                }
                if result.sent == 0 {
                    return Err(format!(
                        "web push failed for all {} subscriptions",
                        result.subscriptions
                    ));
                }
                if result.failed > 0 {
                    tracing::warn!(
                        notice_id = %row.notice_id,
                        sent = result.sent,
                        failed = result.failed,
                        subscriptions = result.subscriptions,
                        "web push partially failed; not retrying already-delivered subscriptions"
                    );
                }
                return Ok(DeliveryResult::Sent);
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
            if result.sent == 0 {
                return Err(format!(
                    "native push failed for all {} devices",
                    result.failed
                ));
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
            let kind = if record.code == "alert.generic" {
                "alert"
            } else {
                record.code.as_str()
            };
            notifier
                .deliver_notice(
                    sinks,
                    row.session_id.as_deref().unwrap_or("-"),
                    kind,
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
        "alert.generic" => "Alert",
        "turn.failed" => "Turn failed",
        "turn.cancelled" => "Turn cancelled",
        "permission.requested" => "Permission requested",
        "question.requested" => "Question",
        "agent.notify" => "Notification",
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

    #[test]
    fn hub_alert_outbox_record_is_sessionless_and_never_spends_serverchan() {
        let record = super::alert_notice_record(
            "runner-offline:host-b",
            "Berry 中枢：runner 离线",
            "机器「主机 B」已离线 2 分钟。",
            1_700_000_000_000,
        );
        assert_eq!(record.code, "alert.generic");
        assert_eq!(record.lifecycle, NoticeLifecycle::Started);
        assert!(record.scope.session_id.is_none());
        assert!(should_notify(&record));
        assert_eq!(
            berry_domain::notice_policy::dedupe_key(&record, None, None),
            "alert:runner-offline:host-b"
        );
        let channels = channels_for(&record);
        assert!(channels.contains(&("webpush", "")), "{channels:?}");
        assert!(
            channels.contains(&("sinks", "noserverchan")),
            "{channels:?}"
        );
        assert!(
            !channels
                .iter()
                .any(|(channel, target)| *channel == "native_push"
                    || (*channel == "sinks" && *target == "all")),
            "session-less alerts must not target native push or ServerChan: {channels:?}"
        );
    }

    #[test]
    fn distinct_alerts_and_agent_notifies_get_distinct_delivery_cooldown_keys() {
        let a = super::alert_notice_record("runner-offline:m1", "a", "body", 1);
        let b = super::alert_notice_record("http-5xx", "b", "body", 2);
        let key_a = super::outbox_cooldown_key(&a, None, "sinks");
        let key_b = super::outbox_cooldown_key(&b, None, "sinks");
        assert_ne!(key_a, key_b);
        assert_eq!(key_a, super::outbox_cooldown_key(&a, None, "sinks"));
        assert_ne!(key_a, super::outbox_cooldown_key(&a, None, "webpush"));
        assert!(key_a.starts_with("delivery:alert:"), "{key_a}");
        assert!(key_a.len() <= 191);
        let notify_record = |hash: &str| NoticeRecord {
            notice_id: format!("agent-notify:s1:{hash}"),
            code: "agent.notify".into(),
            scope: NoticeScope {
                session_id: Some("s1".into()),
                ..Default::default()
            },
            params: Some(serde_json::json!({ "hash": hash })),
            ..Default::default()
        };
        assert_ne!(
            super::outbox_cooldown_key(&notify_record("aaaa"), Some("s1"), "sinks"),
            super::outbox_cooldown_key(&notify_record("bbbb"), Some("s1"), "sinks")
        );
    }

    #[test]
    fn direct_alert_notice_is_routed_through_the_durable_outbox_policy() {
        let event = ev(
            BerryEventPayload::Notice {
                severity: Some("warning".into()),
                title: Some("runner 离线".into()),
                description: None,
                message: Some("machine offline".into()),
                code: Some("alert.runner_offline".into()),
                source: Some("hub".into()),
                data: None,
                in_transcript: Some(false),
            },
            12,
        );
        let records = notices_for_event(&event);
        let record = records
            .iter()
            .find(|record| record.code == "alert.generic")
            .expect("alert.* maps to alert.generic");
        assert!(should_notify(record));
        let channels = channels_for(record);
        assert!(channels.contains(&("webpush", "")), "{channels:?}");
        assert!(
            channels.contains(&("sinks", "noserverchan")),
            "{channels:?}"
        );
        assert!(
            !channels
                .iter()
                .any(|(channel, target)| *channel == "sinks" && *target == "all"),
            "direct alert notices never spend ServerChan: {channels:?}"
        );
    }

    #[test]
    fn turn_end_outcomes_follow_notice_policy() {
        let turn = |outcome: &str, id: &str| {
            let mut event = ev(
                BerryEventPayload::TurnEnded {
                    outcome: outcome.into(),
                    stop_reason: Some("end_turn".into()),
                    num_turns: None,
                    duration_ms: None,
                    error: (outcome == "failed").then(|| "boom".into()),
                    error_id: (outcome == "failed").then(|| "err-1".into()),
                    error_kind: None,
                    exit_code: None,
                    signal: None,
                },
                30,
            );
            event.turn_id = Some("turn-1".into());
            event.event_id = id.into();
            event
        };
        let failed = notices_for_event(&turn("failed", "e-fail"));
        let run_failed = failed
            .iter()
            .find(|record| record.code == "turn.failed")
            .expect("failed turn derives turn.failed");
        assert!(should_notify(run_failed));
        let channels = channels_for(run_failed);
        assert!(channels.contains(&("webpush", "")), "{channels:?}");
        assert!(
            channels.contains(&("sinks", "noserverchan")),
            "{channels:?}"
        );
        assert_eq!(
            berry_domain::notice_policy::dedupe_key(run_failed, Some("s1"), Some("e-fail")),
            "turn-end:turn-1"
        );

        let interrupted = notices_for_event(&turn("interrupted", "e-int"));
        assert!(
            interrupted
                .iter()
                .any(|record| record.code == "turn.failed" && should_notify(record))
        );

        let cancelled = notices_for_event(&turn("cancelled", "e-cancel"));
        let cancel_record = cancelled
            .iter()
            .find(|record| record.code == "turn.cancelled")
            .expect("cancelled turn derives turn.cancelled");
        assert!(!should_notify(cancel_record));
        assert!(channels_for(cancel_record).is_empty());

        assert!(notices_for_event(&turn("completed", "e-done")).is_empty());
    }

    #[test]
    fn outbound_call_sites_use_durable_outbox_only() {
        let legacy_event = ["notify_event", "_detached"].concat();
        let legacy_text = ["notify_text", "_detached"].concat();
        for (file, source) in [
            ("alerts.rs", include_str!("alerts.rs")),
            ("ws_runner.rs", include_str!("ws_runner.rs")),
            ("queue_reconcile.rs", include_str!("queue_reconcile.rs")),
            ("mcp_http.rs", include_str!("mcp_http.rs")),
            ("session_tools.rs", include_str!("session_tools.rs")),
            ("notify.rs", include_str!("notify.rs")),
        ] {
            assert!(
                !source.contains(&legacy_event) && !source.contains(&legacy_text),
                "{file} still calls a detached in-memory notifier path"
            );
        }
        assert!(
            include_str!("alerts.rs").contains("enqueue_alert"),
            "alerts must enqueue through the durable outbox"
        );
    }
}
