//! Event log: append with idempotency + authoritative (epoch, seq), cursor pages.

use berry_protocol::{
    BerryEvent, BerryEventPayload, Channel, EventBatchKind, EventCursor, EventSource, Origin,
    StreamKind,
};
use sqlx::mysql::{MySql, MySqlRow};
use sqlx::{Row, Transaction};

use crate::models::{AppendOutcome, EventPage};
use crate::store::now_ms;
use crate::{Result, Store, StoreError};
use tracing::warn;

const EVENT_COLUMNS: &str = "event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, source_seq, ingested_at, source_json, channel, origin, parent_event_id, correlation_id, payload";

fn parse_channel(raw: &str) -> Channel {
    match raw {
        "state" => Channel::State,
        "control" => Channel::Control,
        "diagnostic" => Channel::Diagnostic,
        _ => Channel::Transcript,
    }
}

fn parse_origin(raw: &str) -> Option<Origin> {
    match raw {
        "live" => Some(Origin::Live),
        "replay" => Some(Origin::Replay),
        _ => None,
    }
}

pub(crate) fn row_to_event(row: &MySqlRow) -> Result<BerryEvent> {
    let event_id: String = row.try_get("event_id")?;
    let schema_version: u16 = row.try_get("schema_version")?;
    let session_id: String = row.try_get("session_id")?;
    let turn_id: Option<String> = row.try_get("turn_id")?;
    let epoch: i64 = row.try_get("epoch")?;
    let seq: i64 = row.try_get("seq")?;
    let timestamp: i64 = row.try_get("timestamp")?;
    let source_seq: Option<i64> = row.try_get("source_seq")?;
    let ingested_at: i64 = row.try_get("ingested_at")?;
    let source_json: Option<String> = row.try_get("source_json")?;
    let channel_raw: String = row.try_get("channel")?;
    let origin_raw: String = row.try_get("origin")?;
    let parent_event_id: Option<String> = row.try_get("parent_event_id")?;
    let correlation_id: Option<String> = row.try_get("correlation_id")?;
    let payload_json: String = row.try_get("payload")?;

    let source: EventSource = match source_json {
        Some(raw) if !raw.is_empty() => serde_json::from_str(&raw)?,
        _ => EventSource::default(),
    };
    let payload: BerryEventPayload = serde_json::from_str(&payload_json)?;

    Ok(BerryEvent {
        schema_version,
        event_id,
        session_id,
        turn_id,
        epoch: Some(epoch),
        seq: Some(seq),
        timestamp,
        source_seq,
        ingested_at: Some(ingested_at),
        source,
        parent_event_id,
        correlation_id,
        channel: parse_channel(&channel_raw),
        origin: parse_origin(&origin_raw),
        payload,
    })
}

/// SQL body for the conversation-content event types (one list, defined in
/// `berry_protocol::event_class`).
pub(crate) fn content_event_types_sql() -> String {
    berry_protocol::event_class::content_event_types_sql()
}

/// Whether an event is conversation content: a row a person reads in the
/// transcript. Only content advances a session's content revision
/// (`transcript_seq`) and the unread mark.
pub(crate) fn is_content_event_type(event_type: &str) -> bool {
    berry_protocol::event_class::is_content_event(event_type)
}

/// Enqueue durable outbox intents for one direct `Notice` event using the
/// shared pure notice policy. The event row is already stamped with its
/// authoritative epoch/seq in `tx`.
async fn enqueue_direct_notice_outbox(
    tx: &mut Transaction<'_, MySql>,
    event: &BerryEvent,
    now: i64,
) -> Result<()> {
    use berry_domain::notice_policy::{
        channels_for, outbox_payload, sanitize_record, should_notify,
    };
    let mut state = berry_domain::NoticeState::new();
    for mut record in state.apply_event(event).into_iter().filter(should_notify) {
        sanitize_record(&mut record);
        let payload = outbox_payload(&record);
        if payload.is_empty() {
            continue;
        }
        for (channel, target) in channels_for(&record) {
            let dedupe = format!("{}:{}:{}", record.notice_id, channel, target);
            Store::upsert_notice_outbox_in_tx(
                tx,
                &record.notice_id,
                &dedupe,
                Some(&event.session_id),
                &record.code,
                channel,
                target,
                Some(&payload),
                now,
            )
            .await?;
        }
    }
    Ok(())
}

/// Append a batch of events in one transaction: one session lock, one
/// idempotency lookup, one head allocation, one projection load/save. A
/// runner sends many small batches (a streaming delta burst), so the fixed
/// per-statement cost matters more than anything else on this path.
async fn append_events_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    events: Vec<BerryEvent>,
    notice_outbox: bool,
) -> Result<Vec<AppendOutcome>> {
    use std::collections::HashMap;
    let append_started = std::time::Instant::now();
    if events.is_empty() {
        return Ok(Vec::new());
    }
    // Lock the session row once: serializes appends for one session and fixes
    // the epoch every event in this batch belongs to.
    let session = sqlx::query(
        "SELECT epoch, permission_mode, interaction_mode, title_locked, title FROM sessions WHERE id = ? FOR UPDATE",
    )
    .bind(session_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(session) = session else {
        return Err(StoreError::SessionNotFound(session_id.to_string()));
    };
    let epoch: i64 = session.try_get("epoch")?;
    let session_permission_mode: Option<String> = session.try_get("permission_mode")?;
    let session_interaction_mode: Option<String> = session.try_get("interaction_mode")?;
    let title_locked: i8 = session.try_get("title_locked")?;
    let session_title: Option<String> = session.try_get("title")?;

    // Idempotency: stored positions of the event ids in this batch, in one
    // query per chunk instead of one SELECT per event.
    let mut existing: HashMap<String, (i64, i64, i64, String, String)> = HashMap::new();
    {
        let mut ids: Vec<&str> = Vec::new();
        for event in &events {
            if !ids.contains(&event.event_id.as_str()) {
                ids.push(event.event_id.as_str());
            }
        }
        for chunk in ids.chunks(256) {
            let placeholders = vec!["?"; chunk.len()].join(",");
            let sql = format!(
                "SELECT event_id, epoch, seq, ingested_at, event_type, payload FROM session_events \
                 WHERE session_id = ? AND event_id IN ({placeholders})"
            );
            let mut query = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(session_id);
            for id in chunk {
                query = query.bind(*id);
            }
            let rows = query.fetch_all(&mut **tx).await?;
            for row in &rows {
                let id: String = row.try_get("event_id")?;
                existing.insert(
                    id,
                    (
                        row.try_get("epoch")?,
                        row.try_get("seq")?,
                        row.try_get("ingested_at")?,
                        row.try_get("event_type")?,
                        row.try_get("payload")?,
                    ),
                );
            }
        }
    }

    let now = now_ms();
    let mut next_seq: Option<i64> = None;
    let mut outcomes: Vec<AppendOutcome> = Vec::with_capacity(events.len());
    // The projection is loaded once and saved once when a new event changes it.
    let mut projection: Option<crate::projection::SessionStateProjection> = None;
    let mut projection_dirty = false;
    // Whether this transaction made sure the session has a state row (a tool
    // event is kept beside that row, and a snapshot is read from it).
    let mut state_row_ensured = false;
    let mut last_new_seq: Option<i64> = None;
    let mut last_content_seq: Option<i64> = None;
    let mut mode_permission: Option<String> = None;
    let mut mode_interaction: Option<String> = None;
    let mut title: Option<String> = None;
    let mut model: Option<String> = None;

    for mut event in events {
        if let Some((stored_epoch, stored_seq, stored_ingested, stored_type, stored_payload)) =
            existing.get(&event.event_id).cloned()
        {
            // An id is the event's identity, so a duplicate is a retry of the
            // same event — unless the payload differs: then two different
            // events collided and dropping the newcomer would silently lose
            // it. Say so instead of hiding the collision.
            let incoming_type = event.payload.type_name();
            let incoming_payload = serde_json::to_string(&event.payload).unwrap_or_default();
            if stored_type != incoming_type || stored_payload != incoming_payload {
                warn!(
                    session_id,
                    event_id = %event.event_id,
                    stored_type = %stored_type,
                    incoming_type,
                    "duplicate event id with different payload; keeping the first"
                );
            }
            event.session_id = session_id.to_string();
            event.epoch = Some(stored_epoch);
            event.seq = Some(stored_seq);
            event.ingested_at = Some(stored_ingested);
            outcomes.push(AppendOutcome {
                event,
                deduplicated: true,
            });
            continue;
        }
        if next_seq.is_none() {
            sqlx::query(
                "INSERT INTO session_event_heads (session_id, epoch, last_seq) VALUES (?, ?, 0) \
                 ON DUPLICATE KEY UPDATE last_seq = last_seq",
            )
            .bind(session_id)
            .bind(epoch)
            .execute(&mut **tx)
            .await?;
            let head = sqlx::query(
                "SELECT last_seq FROM session_event_heads WHERE session_id = ? AND epoch = ? FOR UPDATE",
            )
            .bind(session_id)
            .bind(epoch)
            .fetch_one(&mut **tx)
            .await?;
            let last_seq: i64 = head.try_get("last_seq")?;
            next_seq = Some(last_seq + 1);
        }
        let seq = next_seq.unwrap_or(1);
        next_seq = Some(seq + 1);

        if event.timestamp == 0 {
            event.timestamp = now;
        }
        // Keep the producer's schema_version (defaults to 1 on the wire); the
        // hub validates the accepted range before an event gets here (A-13).
        event.session_id = session_id.to_string();
        event.epoch = Some(epoch);
        event.seq = Some(seq);
        event.ingested_at = Some(now);
        if event.timestamp > 0 {
            let origin = event
                .origin
                .as_ref()
                .map(|origin| origin.as_str())
                .unwrap_or("unknown");
            crate::ingest_metrics::observe_event_lag(
                origin,
                (now - event.timestamp).max(0) as f64 / 1000.0,
            );
        }
        // A runner/agent title event never overrides a locked title: keep
        // the event log truthful with applied:false and the actual title.
        if let BerryEventPayload::SessionTitleChanged {
            title: new_title,
            actor,
            applied,
            locked,
            cleared,
            ..
        } = &mut event.payload
        {
            let user_edit = actor.as_deref() == Some("user");
            if title_locked != 0 && !user_edit {
                *new_title = session_title.clone().unwrap_or_default();
                *applied = Some(false);
                *locked = Some(true);
                *cleared = Some(false);
            } else if applied.is_none() {
                *applied = Some(true);
                if locked.is_none() {
                    *locked = Some(title_locked != 0);
                }
            }
        }

        let event_type = event.payload.type_name().to_string();
        let channel = event.channel.as_str().to_string();
        let origin = event
            .origin
            .map(|o| o.as_str().to_string())
            .unwrap_or_else(|| Origin::Live.as_str().to_string());
        let source_json = serde_json::to_string(&event.source)?;
        let payload_json = serde_json::to_string(&event.payload)?;

        sqlx::query(
            "INSERT INTO session_events \
             (session_id, epoch, seq, event_id, schema_version, event_type, turn_id, channel, origin, source_seq, `timestamp`, ingested_at, source_json, parent_event_id, correlation_id, payload) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(session_id)
        .bind(epoch)
        .bind(seq)
        .bind(&event.event_id)
        .bind(event.schema_version)
        .bind(&event_type)
        .bind(&event.turn_id)
        .bind(&channel)
        .bind(&origin)
        .bind(event.source_seq)
        .bind(event.timestamp)
        .bind(now)
        .bind(&source_json)
        .bind(&event.parent_event_id)
        .bind(&event.correlation_id)
        .bind(&payload_json)
        .execute(&mut **tx)
        .await?;
        existing.insert(
            event.event_id.clone(),
            (epoch, seq, now, event_type.clone(), payload_json.clone()),
        );
        // W0-01: a direct outbound notice's durable outbox intents are written
        // in the same transaction as its event row, so a crash between commit
        // and a detached planner pass cannot lose a P0 notification.
        if notice_outbox
            && !matches!(event.origin, Some(Origin::Replay))
            && matches!(event.payload, BerryEventPayload::Notice { .. })
        {
            enqueue_direct_notice_outbox(tx, &event, now).await?;
        }
        // The session's live turn lives on its row (migration 0022), written in
        // the same transaction as the event that says it: a hub that starts
        // again knows what the session is running before any runner hello.
        match &event.payload {
            BerryEventPayload::TurnStarted { .. } => {
                let turn_id = event
                    .turn_id
                    .as_deref()
                    .or(event.source.native_turn_id.as_deref())
                    .map(str::trim)
                    .filter(|id| !id.is_empty());
                if let Some(turn_id) = turn_id {
                    sqlx::query(
                        "UPDATE sessions SET active_turn_id = ?, active_turn_started_at = ?, \
                         dispatched_command_id = NULL, active_prompt_message_id = NULL \
                         WHERE id = ?",
                    )
                    .bind(turn_id)
                    .bind(event.timestamp)
                    .bind(session_id)
                    .execute(&mut **tx)
                    .await?;
                }
            }
            BerryEventPayload::TurnEnded { .. } => {
                let ended = event
                    .turn_id
                    .as_deref()
                    .or(event.source.native_turn_id.as_deref())
                    .map(str::trim)
                    .filter(|id| !id.is_empty());
                // A superseded turn's late end must not clear the newer one:
                // the row is cleared only when the ended id is still the one
                // it holds (or it holds none).
                match ended {
                    Some(ended) => {
                        sqlx::query(
                            "UPDATE sessions SET active_turn_id = NULL, active_turn_started_at = NULL, \
                             dispatched_command_id = NULL, active_prompt_message_id = NULL \
                             WHERE id = ? AND (active_turn_id IS NULL OR active_turn_id = ?)",
                        )
                        .bind(session_id)
                        .bind(ended)
                        .execute(&mut **tx)
                        .await?;
                    }
                    None => {
                        sqlx::query(
                            "UPDATE sessions SET active_turn_id = NULL, active_turn_started_at = NULL, \
                             dispatched_command_id = NULL, active_prompt_message_id = NULL WHERE id = ?",
                        )
                        .bind(session_id)
                        .execute(&mut **tx)
                        .await?;
                    }
                }
            }
            _ => {}
        }
        last_new_seq = Some(seq);
        if is_content_event_type(&event_type) {
            last_content_seq = Some(seq);
        }
        if let BerryEventPayload::SessionModeChanged {
            permission_mode,
            interaction_mode,
            ..
        } = &event.payload
        {
            if let Some(pm) = permission_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                mode_permission = Some(pm.to_string());
            }
            if let Some(im) = interaction_mode.as_deref().filter(|s| !s.trim().is_empty()) {
                mode_interaction = Some(im.to_string());
            }
        }
        if let BerryEventPayload::SessionConfigChanged { config } = &event.payload {
            if let Some(pm) = config
                .permission_mode
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                mode_permission = Some(pm.to_string());
            }
            if let Some(im) = config
                .interaction_mode
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                mode_interaction = Some(im.to_string());
            }
            if let Some(m) = config
                .model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                model = Some(m.to_string());
            }
        }
        if let BerryEventPayload::SessionTitleChanged {
            title: new_title,
            applied,
            cleared,
            ..
        } = &event.payload
        {
            let trimmed = new_title.trim();
            let effective = applied != &Some(false);
            if title_locked == 0 && effective {
                if cleared == &Some(true) || trimmed.is_empty() {
                    title = None;
                } else {
                    title = Some(trimmed.to_string());
                }
            }
        }
        if let Some((reading, implied)) = crate::projection::tool_reading(&event.payload) {
            // A tool call is a row of its own: one record is read and one
            // written, not the session's whole state.
            if !state_row_ensured {
                crate::session_state::ensure_projection_row_in_tx(tx, session_id, now).await?;
                state_row_ensured = true;
            }
            crate::session_state::upsert_tool_record_in_tx(tx, session_id, seq, reading, implied)
                .await?;
        } else {
            if let BerryEventPayload::TurnEnded { .. } = &event.payload {
                crate::session_state::close_open_tool_records_in_tx(
                    tx,
                    session_id,
                    crate::projection::ts_opt(event.timestamp),
                )
                .await?;
            }
            if crate::projection::projection_affected(&event.payload) {
                if projection.is_none() {
                    let mut loaded = crate::session_state::load_projection_in_tx(tx, session_id)
                        .await?
                        .unwrap_or_default();
                    let mode = loaded.mode.get_or_insert_default();
                    if mode.permission_mode.is_none() {
                        mode.permission_mode = session_permission_mode.clone();
                    }
                    if mode.interaction_mode.is_none() {
                        mode.interaction_mode = session_interaction_mode.clone();
                    }
                    projection = Some(loaded);
                }
                if let Some(projection) = projection.as_mut() {
                    projection.apply(&event);
                    projection_dirty = true;
                }
            }
        }

        outcomes.push(AppendOutcome {
            event,
            deduplicated: false,
        });
    }

    if let Some(last_seq) = last_new_seq {
        sqlx::query(
            "UPDATE session_event_heads SET last_seq = ? WHERE session_id = ? AND epoch = ?",
        )
        .bind(last_seq)
        .bind(session_id)
        .bind(epoch)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "UPDATE sessions SET last_seq = ?, last_event_at = ?, updated_at = ? WHERE id = ?",
        )
        .bind(last_seq)
        .bind(now)
        .bind(now)
        .bind(session_id)
        .execute(&mut **tx)
        .await?;
    }
    if let Some(seq) = last_content_seq {
        sqlx::query("UPDATE sessions SET transcript_seq = ? WHERE id = ?")
            .bind(seq)
            .bind(session_id)
            .execute(&mut **tx)
            .await?;
    }
    if mode_permission.is_some() || mode_interaction.is_some() || model.is_some() {
        sqlx::query(
            "UPDATE sessions SET permission_mode = COALESCE(?, permission_mode), \
             interaction_mode = COALESCE(?, interaction_mode), \
             model = COALESCE(?, model), updated_at = ? WHERE id = ?",
        )
        .bind(mode_permission)
        .bind(mode_interaction)
        .bind(model)
        .bind(now)
        .bind(session_id)
        .execute(&mut **tx)
        .await?;
    }
    if let Some(title) = title {
        sqlx::query("UPDATE sessions SET title = ? WHERE id = ?")
            .bind(title)
            .bind(session_id)
            .execute(&mut **tx)
            .await?;
    }
    if projection_dirty && let Some(projection) = projection {
        crate::session_state::save_projection_in_tx(tx, session_id, &projection, now).await?;
    }
    crate::ingest_metrics::observe_append_tx(append_started.elapsed().as_secs_f64());
    Ok(outcomes)
}

impl Store {
    /// Append one event in its own transaction. Idempotent on
    /// `(session_id, event_id)`.
    pub async fn append_event(&self, session_id: &str, event: BerryEvent) -> Result<AppendOutcome> {
        let mut tx = self.pool.begin().await?;
        let mut outcomes = append_events_in_tx(
            &mut tx,
            session_id,
            vec![event],
            self.notice_outbox_enabled(),
        )
        .await?;
        tx.commit().await?;
        outcomes
            .pop()
            .ok_or_else(|| StoreError::InvalidEvent("append produced no outcome".to_string()))
    }

    /// Append a batch in a single transaction (same idempotency rules).
    pub async fn append_events(
        &self,
        session_id: &str,
        events: Vec<BerryEvent>,
    ) -> Result<Vec<AppendOutcome>> {
        let mut tx = self.pool.begin().await?;
        let out =
            append_events_in_tx(&mut tx, session_id, events, self.notice_outbox_enabled()).await?;
        tx.commit().await?;
        Ok(out)
    }

    /// Rename a session as its agent asked to (`SessionTitleChanged`, B-07):
    /// the event is kept and the title applied while the title is not the
    /// user's; nothing is written and [`StoreError::TitleLocked`] is returned
    /// when it is — a lock taken while the call was on its way included — so
    /// no event ever says a title the row does not have.
    pub async fn append_agent_rename(
        &self,
        session_id: &str,
        event: BerryEvent,
    ) -> Result<AppendOutcome> {
        let mut tx = self.pool.begin().await?;
        let locked: Option<i8> =
            sqlx::query_scalar("SELECT title_locked FROM sessions WHERE id = ? FOR UPDATE")
                .bind(session_id)
                .fetch_optional(&mut *tx)
                .await?;
        match locked {
            None => return Err(StoreError::SessionNotFound(session_id.to_string())),
            Some(0) => {}
            Some(_) => return Err(StoreError::TitleLocked),
        }
        let mut outcomes = append_events_in_tx(
            &mut tx,
            session_id,
            vec![event],
            self.notice_outbox_enabled(),
        )
        .await?;
        tx.commit().await?;
        outcomes
            .pop()
            .ok_or_else(|| StoreError::InvalidEvent("append produced no outcome".to_string()))
    }

    /// List events after an optional cursor. Cursor on a different epoch or
    /// past the current max seq yields `snapshot_required`.
    pub async fn list_events(
        &self,
        session_id: &str,
        after: Option<EventCursor>,
        limit: i64,
    ) -> Result<EventPage> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.list");
        let limit = limit.clamp(1, 500);
        let session = sqlx::query("SELECT epoch FROM sessions WHERE id = ?")
            .bind(session_id)
            .fetch_optional(&self.read_pool)
            .await?;
        let Some(session) = session else {
            return Err(StoreError::SessionNotFound(session_id.to_string()));
        };
        let epoch: i64 = session.try_get("epoch")?;

        let mut start_seq: i64 = 0;
        if let Some(cursor) = after {
            if cursor.epoch != epoch {
                return Ok(EventPage::snapshot_required(after, "epoch_changed"));
            }
            let max_row = sqlx::query(
                "SELECT CAST(COALESCE(MAX(seq), 0) AS SIGNED) AS max_seq FROM session_events WHERE session_id = ? AND epoch = ?",
            )
            .bind(session_id)
            .bind(epoch)
            .fetch_one(&self.read_pool)
            .await?;
            let max_seq: i64 = max_row.try_get("max_seq")?;
            if cursor.seq < 0 || cursor.seq > max_seq {
                return Ok(EventPage::snapshot_required(after, "cursor_out_of_range"));
            }
            start_seq = cursor.seq;
        }

        // Berry 2.1 (`W3-1`): on initial replay (`after.is_none()`), when the
        // session carries zero-copy fork lineage in `session_epoch_cuts`, stitch
        // ancestor + child events transparently with dedup protection.
        let mut events = if after.is_none() && !self.list_epoch_cuts(session_id).await?.is_empty() {
            self.list_events_with_lineage(session_id, limit + 1).await?
        } else {
            let sql = format!(
                "SELECT {EVENT_COLUMNS} FROM session_events WHERE session_id = ? AND epoch = ? AND seq > ? ORDER BY seq ASC LIMIT ?"
            );
            let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(session_id)
                .bind(epoch)
                .bind(start_seq)
                .bind(limit + 1)
                .fetch_all(&self.read_pool)
                .await?;
            let mut out = Vec::with_capacity(rows.len());
            for row in &rows {
                out.push(row_to_event(row)?);
            }
            out
        };
        let has_more = events.len() as i64 > limit;
        if has_more {
            events.truncate(limit as usize);
        }
        let next_cursor = events
            .last()
            .and_then(|e| match (e.epoch, e.seq) {
                (Some(epoch), Some(seq)) => Some(EventCursor::new(epoch, seq)),
                _ => None,
            })
            .or(after);

        Ok(EventPage {
            kind: EventBatchKind::Events,
            events,
            next_cursor,
            has_more,
            reason: None,
        })
    }

    /// Recent events of the session's current epoch, in chronological order.
    /// Used by the notification planner to seed its bounded derivation state
    /// after a hub restart (most recent first in SQL, reversed in Rust).
    pub async fn list_recent_events(
        &self,
        session_id: &str,
        limit: i64,
    ) -> Result<Vec<BerryEvent>> {
        let limit = limit.clamp(1, 2000);
        let session = sqlx::query("SELECT epoch FROM sessions WHERE id = ?")
            .bind(session_id)
            .fetch_optional(&self.read_pool)
            .await?;
        let Some(session) = session else {
            return Ok(Vec::new());
        };
        let epoch: i64 = session.try_get("epoch")?;
        let sql = format!(
            "SELECT {EVENT_COLUMNS} FROM session_events WHERE session_id = ? AND epoch = ? ORDER BY seq DESC LIMIT ?"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(epoch)
            .bind(limit)
            .fetch_all(&self.read_pool)
            .await?;
        let mut events = Vec::with_capacity(rows.len());
        for row in &rows {
            events.push(row_to_event(row)?);
        }
        events.reverse();
        Ok(events)
    }

    /// Raw count of events in a session (diagnostics/tests).
    pub async fn count_events(&self, session_id: &str) -> Result<i64> {
        let row = sqlx::query(
            "SELECT CAST(COUNT(*) AS SIGNED) AS n FROM session_events WHERE session_id = ?",
        )
        .bind(session_id)
        .fetch_one(&self.pool)
        .await?;
        let n: i64 = row.try_get("n")?;
        Ok(n)
    }

    /// The events a transcript read is built from, newest first by `seq`
    /// (the caller folds them oldest first), at most `max_rows` of them.
    ///
    /// `until` is exclusive; `None` reads to the end of the log. The rows of
    /// a session's `messages` table are user prompts and final answers only —
    /// a tool call or a reasoning block lives in this log alone, so a page of
    /// the conversation reads the part of it that falls in the page's time.
    pub async fn list_transcript_events(
        &self,
        session_id: &str,
        epoch: i64,
        kinds: TranscriptKinds,
        since: i64,
        until: Option<i64>,
        max_rows: i64,
    ) -> Result<Vec<TranscriptEventRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.transcript");
        let (types, kept) = kinds.sql();
        let sql = format!(
            "SELECT seq, `timestamp`, event_type, payload FROM session_events \
             WHERE session_id = ? AND epoch = ? AND event_type IN {types}{kept} AND `timestamp` >= ? {until} \
             ORDER BY seq DESC LIMIT {limit}",
            until = until.map(|_| "AND `timestamp` < ?").unwrap_or(""),
            limit = max_rows.clamp(1, 50_000),
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(epoch)
            .bind(since);
        if let Some(until) = until {
            query = query.bind(until);
        }
        let rows = query.fetch_all(&self.read_pool).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let payload: String = row.try_get("payload")?;
            out.push(TranscriptEventRow {
                seq: row.try_get("seq")?,
                timestamp: row.try_get("timestamp")?,
                event_type: row.try_get("event_type")?,
                payload: serde_json::from_str(&payload)?,
            });
        }
        Ok(out)
    }

    /// Tool / reasoning-settled events whose journal seq lies in an open
    /// interval (`after` and `before` exclusive), newest first or oldest
    /// first. The timeline endpoint pages by seq (M7.4) instead of by time.
    /// How many conversation-content rows of the session's current epoch come
    /// after `after_seq`: one caller's unread count. Counting rows — not
    /// subtracting seq numbers, which streamed deltas also consume — is what
    /// makes the badge a number of things to read.
    pub async fn count_content_events_after(
        &self,
        session_id: &str,
        epoch: i64,
        after_seq: i64,
    ) -> Result<i64> {
        let sql = format!(
            "SELECT CAST(COUNT(*) AS SIGNED) FROM session_events \
             WHERE session_id = ? AND epoch = ? AND seq > ? AND event_type IN ({})",
            content_event_types_sql()
        );
        let count: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(epoch)
            .bind(after_seq)
            .fetch_one(&self.read_pool)
            .await?;
        Ok(count)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn list_transcript_events_by_seq(
        &self,
        session_id: &str,
        epoch: i64,
        kinds: TranscriptKinds,
        after_excl: Option<i64>,
        before_excl: Option<i64>,
        newest_first: bool,
        max_rows: i64,
    ) -> Result<Vec<TranscriptEventRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.transcript_by_seq");
        let (types, kept) = kinds.sql();
        let mut sql = format!(
            "SELECT seq, `timestamp`, event_type, payload FROM session_events \
             WHERE session_id = ? AND epoch = ? AND event_type IN {types}{kept}"
        );
        if after_excl.is_some() {
            sql.push_str(" AND seq > ?");
        }
        if before_excl.is_some() {
            sql.push_str(" AND seq < ?");
        }
        sql.push_str(if newest_first {
            " ORDER BY seq DESC LIMIT ?"
        } else {
            " ORDER BY seq ASC LIMIT ?"
        });
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(epoch);
        if let Some(after) = after_excl {
            query = query.bind(after);
        }
        if let Some(before) = before_excl {
            query = query.bind(before);
        }
        let rows = query
            .bind(max_rows.clamp(1, 50_000))
            .fetch_all(&self.read_pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let payload: String = row.try_get("payload")?;
            out.push(TranscriptEventRow {
                seq: row.try_get("seq")?,
                timestamp: row.try_get("timestamp")?,
                event_type: row.try_get("event_type")?,
                payload: serde_json::from_str(&payload)?,
            });
        }
        Ok(out)
    }

    /// The journal seqs of one session's tool boundary events
    /// (`tool.started` / `tool.completed` / `tool.failed` / `tool.cancelled`)
    /// in an open seq interval, newest first or oldest first, without the
    /// payloads. A timeline page uses these to find the seq span it has to
    /// fold: every tool row the page can show has a boundary event (a call
    /// row its `tool.started`, a result row its terminal event), so reading
    /// every `tool.*` event of the whole session just to show its newest
    /// page is wasted work — a 1,800-call session carries ~10 MB of them and
    /// spent half a second on every open (2026-12-29).
    pub async fn list_tool_boundary_seqs(
        &self,
        session_id: &str,
        epoch: i64,
        after_excl: Option<i64>,
        before_excl: Option<i64>,
        newest_first: bool,
        limit: i64,
    ) -> Result<Vec<i64>> {
        let mut sql = String::from(
            "SELECT seq FROM session_events \
             WHERE session_id = ? AND epoch = ? \
               AND event_type IN ('tool.started', 'tool.completed', 'tool.failed', 'tool.cancelled')",
        );
        if after_excl.is_some() {
            sql.push_str(" AND seq > ?");
        }
        if before_excl.is_some() {
            sql.push_str(" AND seq < ?");
        }
        sql.push_str(if newest_first {
            " ORDER BY seq DESC LIMIT ?"
        } else {
            " ORDER BY seq ASC LIMIT ?"
        });
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(epoch);
        if let Some(after) = after_excl {
            query = query.bind(after);
        }
        if let Some(before) = before_excl {
            query = query.bind(before);
        }
        let rows = query
            .bind(limit.clamp(1, 50_000))
            .fetch_all(&self.read_pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row.try_get("seq")?);
        }
        Ok(out)
    }

    /// How many times a notice of `code` for one turn was already said — by
    /// the runner or by the hub — and when the last of those lines was said.
    pub async fn turn_notice_count(
        &self,
        session_id: &str,
        turn_id: &str,
        code: &str,
    ) -> Result<(usize, Option<i64>)> {
        let row = sqlx::query(
            "SELECT COUNT(*) AS n, MAX(`timestamp`) AS last_at FROM session_events \
             WHERE session_id = ? AND turn_id = ? AND event_type = 'notice' \
               AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.code')) = ?",
        )
        .bind(session_id)
        .bind(turn_id)
        .bind(code)
        .fetch_one(&self.pool)
        .await?;
        let n: i64 = row.try_get("n")?;
        let last_at: Option<i64> = row.try_get("last_at")?;
        Ok((n.max(0) as usize, last_at))
    }

    /// How many times the silence of one turn was already spoken of — by the
    /// runner or by the hub — and when the last of those lines was said.
    pub async fn turn_stall_notices(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<(usize, Option<i64>)> {
        self.turn_notice_count(session_id, turn_id, "turn.stalled")
            .await
    }

    /// What one turn did, as `(last_at, answered_at)`: when the agent's last
    /// word of it was — its newest event that is not a `notice`, which only
    /// speaks of its silence — and when it gave its answer
    /// (`usage.round_summary`), if it did. These tell apart a turn that is
    /// open and quiet because it is at work, one nobody is driving, and one
    /// that answered and stayed open.
    pub async fn turn_activity(
        &self,
        session_id: &str,
        turn_id: &str,
    ) -> Result<(Option<i64>, Option<i64>)> {
        let row = sqlx::query(
            "SELECT MAX(CASE WHEN event_type <> 'notice' THEN `timestamp` END) AS last_at, \
                    MAX(CASE WHEN event_type = 'usage.round_summary' THEN `timestamp` END) AS answered_at \
             FROM session_events WHERE session_id = ? AND turn_id = ?",
        )
        .bind(session_id)
        .bind(turn_id)
        .fetch_one(&self.pool)
        .await?;
        let last_at: Option<i64> = row.try_get("last_at")?;
        let answered_at: Option<i64> = row.try_get("answered_at")?;
        Ok((last_at, answered_at))
    }

    /// Earlier tool events of one call id, oldest first, before `before_seq`.
    /// Used for a call whose first event inside a transcript window is a
    /// continuation (`tool.updated`/`tool.completed`, started before the
    /// window began) so its real start, name and input can be folded in.
    pub async fn list_tool_call_events_before(
        &self,
        session_id: &str,
        epoch: i64,
        call_id: &str,
        before_seq: i64,
        limit: i64,
    ) -> Result<Vec<TranscriptEventRow>> {
        let sql = "SELECT seq, `timestamp`, event_type, payload FROM session_events \
             WHERE session_id = ? AND epoch = ? AND seq < ? AND event_type IN ( \
               'tool.started', 'tool.updated', 'tool.output', 'tool.diff', \
               'tool.completed', 'tool.failed', 'tool.cancelled') \
               AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) = ? \
             ORDER BY seq ASC LIMIT ?";
        let rows = sqlx::query(sql)
            .bind(session_id)
            .bind(epoch)
            .bind(before_seq)
            .bind(call_id)
            .bind(limit.clamp(1, 512))
            .fetch_all(&self.read_pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let payload: String = row.try_get("payload")?;
            out.push(TranscriptEventRow {
                seq: row.try_get("seq")?,
                timestamp: row.try_get("timestamp")?,
                event_type: row.try_get("event_type")?,
                payload: serde_json::from_str(&payload)?,
            });
        }
        Ok(out)
    }

    /// The same lookback for many calls at once. `bounds` pairs each call id
    /// with the seq its window began at; rows older than that boundary come
    /// back per call id, oldest first, at most `limit` of each. One read of
    /// the log serves every call on a page — a session whose tools were kept
    /// without `tool.started` (dsh: `tool.completed` only) used to cost one
    /// scan per call, and a page took tens of seconds (2026-12-29).
    pub async fn list_tool_call_events_before_many(
        &self,
        session_id: &str,
        epoch: i64,
        bounds: &[(String, i64)],
        limit: i64,
    ) -> Result<std::collections::HashMap<String, Vec<TranscriptEventRow>>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("events.tool_lookback");
        let mut out: std::collections::HashMap<String, Vec<TranscriptEventRow>> =
            std::collections::HashMap::new();
        let limit = limit.clamp(1, 512) as usize;
        // Only a call that has a `tool.started` before its page boundary can
        // be completed by lookback (the fold only includes a chain whose first
        // event is `tool.started`). Find those starts through the
        // `(session_id, event_type)` index — the previous query scanned the
        // whole epoch's payloads with JSON_EXTRACT, which took ~10s and held
        // the write pool on long sessions. Then read each started call's
        // bounded [start, boundary) range in primary-key order.
        for chunk in bounds.chunks(500) {
            let Some(max_before) = chunk.iter().map(|(_, seq)| *seq).max() else {
                continue;
            };
            let bound_of: std::collections::HashMap<&str, i64> =
                chunk.iter().map(|(id, seq)| (id.as_str(), *seq)).collect();
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let start_sql = format!(
                "SELECT seq, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) AS call_id \
                 FROM session_events \
                 WHERE session_id = ? AND event_type = 'tool.started' AND epoch = ? AND seq < ? \
                   AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) IN ({placeholders}) \
                 ORDER BY seq ASC"
            );
            let mut start_query = sqlx::query(sqlx::AssertSqlSafe(start_sql))
                .bind(session_id)
                .bind(epoch)
                .bind(max_before);
            for (call_id, _) in chunk {
                start_query = start_query.bind(call_id);
            }
            let start_rows = start_query.fetch_all(&self.read_pool).await?;
            let mut starts: std::collections::HashMap<String, i64> =
                std::collections::HashMap::new();
            for row in &start_rows {
                let call_id: Option<String> = row.try_get("call_id")?;
                let seq: i64 = row.try_get("seq")?;
                let Some(call_id) = call_id else {
                    continue;
                };
                let Some(bound) = bound_of.get(call_id.as_str()) else {
                    continue;
                };
                if seq < *bound && !starts.contains_key(&call_id) {
                    starts.insert(call_id, seq);
                }
            }
            for (call_id, start_seq) in starts {
                let Some(bound) = bound_of.get(call_id.as_str()).copied() else {
                    continue;
                };
                let rows = sqlx::query(
                    "SELECT seq, `timestamp`, event_type, payload \
                     FROM session_events \
                     WHERE session_id = ? AND epoch = ? AND seq >= ? AND seq < ? \
                       AND event_type IN ( \
                         'tool.started', 'tool.updated', 'tool.output', 'tool.diff', \
                         'tool.completed', 'tool.failed', 'tool.cancelled') \
                       AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.tool.callId')) = ? \
                     ORDER BY seq ASC LIMIT ?",
                )
                .bind(session_id)
                .bind(epoch)
                .bind(start_seq)
                .bind(bound)
                .bind(&call_id)
                .bind(limit as i64)
                .fetch_all(&self.read_pool)
                .await?;
                let mut list = Vec::with_capacity(rows.len());
                for row in &rows {
                    let payload: String = row.try_get("payload")?;
                    list.push(TranscriptEventRow {
                        seq: row.try_get("seq")?,
                        timestamp: row.try_get("timestamp")?,
                        event_type: row.try_get("event_type")?,
                        payload: serde_json::from_str(&payload)?,
                    });
                }
                if !list.is_empty() {
                    out.insert(call_id, list);
                }
            }
        }
        for list in out.values_mut() {
            list.sort_by_key(|row| row.seq);
        }
        Ok(out)
    }

    /// When the reasoning stream `stream_id` first showed its text in the
    /// stretch of the log that leads up to `settled_seq` (the
    /// `thinking.settled` at that seq): the earliest `thinking.delta` of the
    /// stream after the last boundary before it — the `turn.started` of the
    /// turn, or the `thinking.settled` of the block before it, whichever is
    /// nearer. A restarted runner numbers streams again, so the same id can
    /// belong to an earlier turn; that stretch tells them apart. A history
    /// brought over from the old hub has no `turn.started` at all, and a
    /// block of it no deltas: bounded by the block before it, the read is a
    /// handful of rows instead of the whole log up to it. `None` when the
    /// stretch holds no delta of the stream.
    pub async fn thinking_stream_started_at(
        &self,
        session_id: &str,
        epoch: i64,
        stream_id: &str,
        settled_seq: i64,
    ) -> Result<Option<i64>> {
        let turn_row = sqlx::query(
            "SELECT CAST(COALESCE(MAX(seq), 0) AS SIGNED) AS n FROM session_events \
             WHERE session_id = ? AND epoch = ? AND event_type IN ('turn.started', 'thinking.settled') \
               AND seq < ?",
        )
        .bind(session_id)
        .bind(epoch)
        .bind(settled_seq)
        .fetch_one(&self.read_pool)
        .await?;
        let turn_start_seq: i64 = turn_row.try_get("n")?;
        // By the log's own order: a stretch of a turn is a range of `seq`.
        // Without the hint the planner may walk every `thinking.delta` of
        // the session through the type index instead — tens of thousands of
        // rows per lookup on a session that thinks at length.
        let row = sqlx::query(
            "SELECT `timestamp` FROM session_events FORCE INDEX (PRIMARY) \
             WHERE session_id = ? AND epoch = ? AND event_type = 'thinking.delta' \
               AND seq > ? AND seq < ? \
               AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) = ? \
             ORDER BY seq ASC LIMIT 1",
        )
        .bind(session_id)
        .bind(epoch)
        .bind(turn_start_seq)
        .bind(settled_seq)
        .bind(stream_id)
        .fetch_optional(&self.read_pool)
        .await?;
        Ok(row.map(|row| row.try_get("timestamp")).transpose()?)
    }
}

/// One stream still in flight at the end of a session's current epoch: its
/// text so far and the position its next delta continues from. Returned in
/// the session snapshot so a page opened mid-stream (or a client resuming
/// after a gap) starts with the whole stream instead of the tail that fits
/// in the recent-events window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActiveStream {
    pub stream_id: String,
    pub kind: StreamKind,
    pub text: String,
    /// Length of the whole stream in characters (Unicode scalars), which is
    /// what stream `offset`s count.
    pub offset: u64,
    pub turn_id: Option<String>,
    /// The seq of the last event of this stream read.
    pub seq: i64,
}

impl Store {
    /// Streams in flight in the session's current epoch: deltas (or a
    /// snapshot) after the latest `turn.started`, not yet settled. Empty when
    /// the last turn boundary is a `turn.ended`, or when the log holds no
    /// turn boundary at all (imported history).
    pub async fn active_streams(&self, session_id: &str, epoch: i64) -> Result<Vec<ActiveStream>> {
        let mut tx = self.read_pool.begin().await?;
        let active = active_streams_in_tx(&mut tx, session_id, epoch).await?;
        tx.commit().await?;
        Ok(active)
    }
}

pub(crate) async fn active_streams_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    session_id: &str,
    epoch: i64,
) -> Result<Vec<ActiveStream>> {
    /// Above this many characters a baseline is not worth returning: the
    /// client falls back to seeding from the recent-events window.
    const MAX_ACTIVE_BASELINE_CHARS: usize = 2_000_000;
    let boundary = sqlx::query(
        "SELECT seq, event_type FROM session_events \
         WHERE session_id = ? AND epoch = ? AND event_type IN ('turn.started','turn.ended') \
         ORDER BY seq DESC LIMIT 1",
    )
    .bind(session_id)
    .bind(epoch)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(boundary) = boundary else {
        return Ok(Vec::new());
    };
    let boundary_type: Option<String> = boundary.try_get("event_type")?;
    if boundary_type.as_deref() != Some("turn.started") {
        return Ok(Vec::new());
    }
    let start_seq: i64 = boundary.try_get("seq")?;
    let rows = sqlx::query(
        "SELECT seq, turn_id, payload FROM session_events \
         WHERE session_id = ? AND epoch = ? AND seq > ? AND event_type IN ( \
           'message.delta','thinking.delta','message.snapshot','thinking.snapshot', \
           'message.settled','thinking.settled') \
         ORDER BY seq ASC LIMIT 2000",
    )
    .bind(session_id)
    .bind(epoch)
    .bind(start_seq)
    .fetch_all(&mut **tx)
    .await?;
    let mut streams: Vec<ActiveStream> = Vec::new();
    let mut positions: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for row in &rows {
        let seq: i64 = row.try_get("seq")?;
        let turn_id: Option<String> = row.try_get("turn_id")?;
        let raw: String = row.try_get("payload")?;
        let payload: BerryEventPayload = match serde_json::from_str(&raw) {
            Ok(payload) => payload,
            Err(_) => continue,
        };
        match payload {
            BerryEventPayload::MessageDelta { stream, delta, .. }
            | BerryEventPayload::ThinkingDelta { stream, delta, .. } => {
                let index = match positions.get(&stream.stream_id) {
                    Some(index) => *index,
                    None => {
                        positions.insert(stream.stream_id.clone(), streams.len());
                        streams.push(ActiveStream {
                            stream_id: stream.stream_id.clone(),
                            kind: stream.kind,
                            text: String::new(),
                            offset: 0,
                            turn_id: turn_id.clone(),
                            seq,
                        });
                        streams.len() - 1
                    }
                };
                let entry = &mut streams[index];
                entry.kind = stream.kind;
                entry.text.push_str(&delta);
                entry.seq = seq;
                if entry.turn_id.is_none() {
                    entry.turn_id = turn_id.clone();
                }
            }
            BerryEventPayload::MessageSnapshot { stream, text, .. }
            | BerryEventPayload::ThinkingSnapshot { stream, text, .. } => {
                let index = match positions.get(&stream.stream_id) {
                    Some(index) => *index,
                    None => {
                        positions.insert(stream.stream_id.clone(), streams.len());
                        streams.push(ActiveStream {
                            stream_id: stream.stream_id.clone(),
                            kind: stream.kind,
                            text: String::new(),
                            offset: 0,
                            turn_id: turn_id.clone(),
                            seq,
                        });
                        streams.len() - 1
                    }
                };
                let entry = &mut streams[index];
                entry.kind = stream.kind;
                entry.text = text;
                entry.seq = seq;
                if entry.turn_id.is_none() {
                    entry.turn_id = turn_id.clone();
                }
            }
            BerryEventPayload::MessageSettled { stream, .. }
            | BerryEventPayload::ThinkingSettled { stream, .. } => {
                if let Some(index) = positions.remove(&stream.stream_id) {
                    streams[index].seq = -1;
                }
            }
            _ => {}
        }
    }
    let mut active: Vec<ActiveStream> = streams
        .into_iter()
        .filter(|stream| stream.seq >= 0)
        .filter_map(|mut stream| {
            let chars = stream.text.chars().count();
            if chars > MAX_ACTIVE_BASELINE_CHARS {
                return None;
            }
            stream.offset = chars as u64;
            // Drop the empty stream an initial empty delta left behind.
            (!stream.text.is_empty()).then_some(stream)
        })
        .collect();
    active.sort_by_key(|stream| stream.seq);
    Ok(active)
}

impl Store {
    /// The highest number a session's turns were given as `turn_<n>`, or 0
    /// when the log holds none so numbered.
    pub async fn max_turn_number(&self, session_id: &str) -> Result<u64> {
        let rows = sqlx::query(
            "SELECT DISTINCT turn_id FROM session_events WHERE session_id = ? AND turn_id LIKE 'turn_%'",
        )
        .bind(session_id)
        .fetch_all(&self.pool)
        .await?;
        let mut max = 0u64;
        for row in rows {
            let turn_id: Option<String> = row.try_get("turn_id")?;
            if let Some(number) = turn_id
                .as_deref()
                .and_then(|id| id.strip_prefix("turn_"))
                .and_then(|rest| rest.parse::<u64>().ok())
            {
                max = max.max(number);
            }
        }
        Ok(max)
    }

    /// The last turn number a hub handed out for this session, if one was
    /// stored (see `session_turn_counters`).
    pub async fn get_turn_counter(&self, session_id: &str) -> Result<Option<i64>> {
        let row = sqlx::query("SELECT last_number FROM session_turn_counters WHERE session_id = ?")
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row.try_get("last_number")?)),
            None => Ok(None),
        }
    }

    /// Remember the highest turn number handed out for a session, so a
    /// restarted hub seeds from here instead of reading every `turn_<n>` row
    /// of the session's event log (hundreds of thousands in a large session).
    pub async fn set_turn_counter(&self, session_id: &str, last_number: i64) -> Result<()> {
        sqlx::query(
            "INSERT INTO session_turn_counters (session_id, last_number, updated_at) \
             VALUES (?, ?, ?) \
             ON DUPLICATE KEY UPDATE \
               last_number = GREATEST(last_number, VALUES(last_number)), \
               updated_at = VALUES(updated_at)",
        )
        .bind(session_id)
        .bind(last_number)
        .bind(crate::store::now_ms())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The `seq` of the newest `thinking.settled` of each named stream, so a
    /// reader can tell a stream's last block from earlier ones a restarted
    /// runner gave the same id.
    pub async fn latest_reasoning_settled_seqs(
        &self,
        session_id: &str,
        epoch: i64,
        stream_ids: &[String],
    ) -> Result<std::collections::HashMap<String, i64>> {
        let mut out = std::collections::HashMap::new();
        if stream_ids.is_empty() {
            return Ok(out);
        }
        let placeholders = vec!["?"; stream_ids.len()].join(", ");
        let sql = format!(
            "SELECT JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) AS stream_id, \
                    CAST(COALESCE(MAX(seq), 0) AS SIGNED) AS n FROM session_events \
             WHERE session_id = ? AND epoch = ? AND event_type = 'thinking.settled' \
               AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.stream.streamId')) IN ({placeholders}) \
             GROUP BY stream_id"
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(epoch);
        for id in stream_ids {
            query = query.bind(id);
        }
        for row in query.fetch_all(&self.read_pool).await? {
            let stream_id: String = row.try_get("stream_id")?;
            out.insert(stream_id, row.try_get("n")?);
        }
        Ok(out)
    }
}

/// Which transcript-building events a [`Store::list_transcript_events`] read
/// asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranscriptKinds {
    /// Every `tool.*` event: each carries the call's record as the runner
    /// had it at that moment.
    Tools,
    /// `thinking.settled`: a reasoning block's final text.
    ReasoningSettled,
    /// A notice kept in the conversation — one the runner marked
    /// `inTranscript`, a line it said itself; any other notice is a passing
    /// word the timeline does not carry.
    Notices,
}

impl TranscriptKinds {
    /// The event types a read asks for, and what else a row must satisfy.
    fn sql(self) -> (&'static str, &'static str) {
        match self {
            Self::Tools => (
                "('tool.started', 'tool.updated', 'tool.output', 'tool.diff', 'tool.completed', \
                 'tool.failed', 'tool.cancelled')",
                "",
            ),
            Self::ReasoningSettled => ("('thinking.settled')", ""),
            Self::Notices => (
                "('notice')",
                " AND JSON_EXTRACT(payload, '$.inTranscript') = true",
            ),
        }
    }
}

/// One event of a transcript read.
#[derive(Debug, Clone)]
pub struct TranscriptEventRow {
    pub seq: i64,
    pub timestamp: i64,
    pub event_type: String,
    pub payload: serde_json::Value,
}
