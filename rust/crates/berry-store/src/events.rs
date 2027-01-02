//! Event log: append with idempotency + authoritative (epoch, seq), cursor pages.

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, EventSource, Origin};
use sqlx::mysql::{MySql, MySqlRow};
use sqlx::{Row, Transaction};

use crate::models::AppendOutcome;
use crate::store::now_ms;
use crate::{Result, Store, StoreError};
use tracing::warn;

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
        "SELECT epoch, last_seq, permission_mode, interaction_mode, title_locked, title FROM sessions WHERE id = ? FOR UPDATE",
    )
    .bind(session_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(session) = session else {
        return Err(StoreError::SessionNotFound(session_id.to_string()));
    };
    let epoch: i64 = session.try_get("epoch")?;
    let epoch_cap: i64 = session.try_get("last_seq")?;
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
        // Zero-copy lineage: an id inherited from a forked/rewound ancestor is
        // not a physical row of this session, but it is still the same
        // logical event and must deduplicate just like a copied row did.
        if !ids.is_empty() && epoch_cap > 0 {
            let missing: Vec<String> = ids
                .iter()
                .filter(|id| !existing.contains_key(**id))
                .map(|id| (*id).to_string())
                .collect();
            for id in missing {
                if let Some(found) =
                    crate::lineage::find_lineaged_event_by_id(tx, session_id, epoch, epoch_cap, &id)
                        .await?
                {
                    existing.insert(id, found);
                }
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
}
