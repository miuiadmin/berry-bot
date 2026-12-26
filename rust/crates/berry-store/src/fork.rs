//! Session fork and rewind (M3 B5).
//!
//! Fork clones a source session row, its current-epoch event log up to an
//! optional boundary `seq` (`upto_seq`) and its projected messages (plus the
//! `message_search` index) into a fresh session in the same namespace. All of
//! it happens in one transaction under a `SELECT ... FOR UPDATE` lock on the
//! source session.
//!
//! Rewind advances the session to a new epoch and resets the live event log
//! position (`last_seq = 0`) without deleting the old epoch's rows: they stay
//! for audit and `list_events` only ever reads the current epoch. Clients
//! holding a cursor from the old epoch get `snapshot_required(epoch_changed)`.

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use sqlx::Row;

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel, EventSource, Origin,
};

use crate::messages::{extract_searchable_text, write_search_row};
use crate::models::SessionRow;
use crate::projection::SessionStateProjection;
use crate::sessions::{SESSION_COLUMNS, row_to_session};
use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

/// Build the fork's metadata: the source metadata is preserved, and lineage
/// keys `forkedFrom` / `forkedAtSeq` are merged in.
///
/// - A source JSON object keeps all its keys and gains the two lineage keys.
/// - A source non-object (string/number/array) is preserved under
///   `sourceMetadata` in a fresh object.
/// - A missing/null source metadata yields just the lineage object.
fn fork_metadata(source: Option<&Value>, source_id: &str, upto: i64) -> Value {
    let mut map = match source {
        Some(Value::Object(existing)) => existing.clone(),
        Some(other) if !other.is_null() => {
            let mut map = Map::new();
            map.insert("sourceMetadata".to_string(), other.clone());
            map
        }
        _ => Map::new(),
    };
    map.insert(
        "forkedFrom".to_string(),
        Value::String(source_id.to_string()),
    );
    map.insert("forkedAtSeq".to_string(), Value::from(upto));
    Value::Object(map)
}

/// Deterministic, globally unique id for a message copied into a fork.
///
/// The source message id is kept as a readable prefix (up to 48 chars) so the
/// origin stays recognizable; a 12-hex-char digest of `(newSessionId, oldId)`
/// keeps it unique across forks and within the `VARCHAR(64)` column limit
/// (48 + 2 + 12 = 62 chars).
fn fork_message_id(new_session_id: &str, old_message_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(new_session_id.as_bytes());
    hasher.update(b":");
    hasher.update(old_message_id.as_bytes());
    let digest = hex::encode(hasher.finalize());
    let suffix = &digest[..12];
    let base: String = old_message_id.chars().take(48).collect();
    format!("{base}_f{suffix}")
}

impl Store {
    /// Fork a session.
    ///
    /// - `source_id`: session to fork (must exist; `SessionNotFound`).
    /// - `new_id`: id for the fork; generated (`sess_...`) when `None` or
    ///   blank. An existing id yields `StoreError::Conflict`.
    /// - `upto_seq`: boundary event seq (inclusive, current epoch). Defaults
    ///   to the source's `last_seq`; must satisfy `0 <= upto_seq <= last_seq`
    ///   (`StoreError::InvalidEvent` otherwise).
    /// - `tag`: overrides the copied source tag when `Some`.
    ///
    /// Copied events keep their original `event_id`, `seq`, `timestamp`,
    /// `turn_id`, `channel`, `source_seq`, `source_json`, `parent_event_id`,
    /// `correlation_id` and `payload`; they are written under epoch `0` with
    /// `origin = "replay"` and `ingested_at = now` (the fork time), because
    /// they are historical rows replayed into the new session. The new
    /// `session_event_heads` row records `last_seq = upto_seq`.
    ///
    /// Message projection copy: only when `upto_seq > 0` and at least one
    /// event was copied, rows whose `created_at <= cutoff` are copied, where
    /// `cutoff` is the `timestamp` of the last copied event (the event at
    /// `upto_seq` when present). Each copied message gets a fresh id from
    /// [`fork_message_id`]; `seq`, `local_id`, `role`, `content`, `created_at`,
    /// `invoked_at` and `delivery_state` are preserved, and the matching
    /// `message_search` row is written in the same transaction so forked
    /// history stays searchable.
    pub async fn fork_session(
        &self,
        source_id: &str,
        new_id: Option<String>,
        upto_seq: Option<i64>,
        tag: Option<&str>,
    ) -> Result<SessionRow> {
        self.fork_session_with_limit(source_id, new_id, upto_seq, tag, None)
            .await
    }

    /// Fork a session, refusing the copy when the number of current-epoch
    /// events that would be copied exceeds `max_events` (M-10). With
    /// `max_events = None` this behaves exactly like [`Store::fork_session`];
    /// on rejection nothing is written (`StoreError::ForkTooLarge`).
    pub async fn fork_session_with_limit(
        &self,
        source_id: &str,
        new_id: Option<String>,
        upto_seq: Option<i64>,
        tag: Option<&str>,
        max_events: Option<usize>,
    ) -> Result<SessionRow> {
        let mut tx = self.pool.begin().await?;

        // Lock the source session row so its epoch / last_seq cannot move.
        let select_sql = format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ? FOR UPDATE");
        let source_row = sqlx::query(sqlx::AssertSqlSafe(select_sql))
            .bind(source_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(source_row) = source_row else {
            return Err(StoreError::SessionNotFound(source_id.to_string()));
        };
        let source = row_to_session(&source_row)?;

        let upto = upto_seq.unwrap_or(source.last_seq);
        if upto < 0 || upto > source.last_seq {
            return Err(StoreError::InvalidEvent(format!(
                "upto_seq out of range: {upto} (source last_seq {})",
                source.last_seq
            )));
        }

        let new_session_id = match new_id {
            Some(id) if !id.trim().is_empty() => id,
            _ => gen_id("sess"),
        };
        let existing = sqlx::query("SELECT id FROM sessions WHERE id = ?")
            .bind(&new_session_id)
            .fetch_optional(&mut *tx)
            .await?;
        if existing.is_some() {
            return Err(StoreError::Conflict(format!(
                "session id already exists: {new_session_id}"
            )));
        }

        let now = now_ms();
        let metadata = fork_metadata(source.metadata.as_ref(), source_id, upto);
        let metadata_json = serde_json::to_string(&metadata)?;
        let tag_value = match tag {
            Some(t) => Some(t.to_string()),
            None => source.tag.clone(),
        };

        // 1. Copy the current-epoch events at or before the boundary.
        let event_rows = sqlx::query(
            "SELECT seq, event_id, event_type, turn_id, channel, source_seq, `timestamp`, source_json, parent_event_id, correlation_id, payload \
             FROM session_events WHERE session_id = ? AND epoch = ? AND seq <= ? ORDER BY seq ASC",
        )
        .bind(source_id)
        .bind(source.epoch)
        .bind(upto)
        .fetch_all(&mut *tx)
        .await?;
        if let Some(max_events) = max_events
            && event_rows.len() > max_events
        {
            return Err(StoreError::ForkTooLarge(format!(
                "fork would copy {} events (limit {max_events})",
                event_rows.len()
            )));
        }

        let mut last_event_at: Option<i64> = None;
        let mut cutoff_time: Option<i64> = None;
        let mut projection = SessionStateProjection::default();
        {
            let mode = projection.mode.get_or_insert_default();
            mode.permission_mode = source.permission_mode.clone();
            mode.interaction_mode = source.interaction_mode.clone();
        }
        for row in &event_rows {
            let seq: i64 = row.try_get("seq")?;
            let event_id: String = row.try_get("event_id")?;
            let event_type: String = row.try_get("event_type")?;
            let turn_id: Option<String> = row.try_get("turn_id")?;
            let channel: String = row.try_get("channel")?;
            let source_seq: Option<i64> = row.try_get("source_seq")?;
            let timestamp: i64 = row.try_get("timestamp")?;
            let source_json: Option<String> = row.try_get("source_json")?;
            let parent_event_id: Option<String> = row.try_get("parent_event_id")?;
            let correlation_id: Option<String> = row.try_get("correlation_id")?;
            let payload: String = row.try_get("payload")?;

            sqlx::query(
                "INSERT INTO session_events \
                 (session_id, epoch, seq, event_id, event_type, turn_id, channel, origin, source_seq, `timestamp`, ingested_at, source_json, parent_event_id, correlation_id, payload) \
                 VALUES (?, 0, ?, ?, ?, ?, ?, 'replay', ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&new_session_id)
            .bind(seq)
            .bind(&event_id)
            .bind(&event_type)
            .bind(&turn_id)
            .bind(&channel)
            .bind(source_seq)
            .bind(timestamp)
            .bind(now)
            .bind(&source_json)
            .bind(&parent_event_id)
            .bind(&correlation_id)
            .bind(&payload)
            .execute(&mut *tx)
            .await?;

            last_event_at = Some(timestamp);
            cutoff_time = Some(timestamp);

            // Fold the copied event into the forked session's projection so its
            // session_state matches the copied log (origin = replay).
            let payload: BerryEventPayload = serde_json::from_str(&payload)?;
            let source_value: EventSource = source_json
                .as_deref()
                .filter(|raw| !raw.is_empty())
                .map(serde_json::from_str)
                .transpose()?
                .unwrap_or_default();
            let copied_event = BerryEvent {
                schema_version: BERRY_EVENT_SCHEMA_VERSION,
                event_id: event_id.clone(),
                session_id: new_session_id.clone(),
                turn_id: turn_id.clone(),
                epoch: Some(0),
                seq: Some(seq),
                timestamp,
                source_seq,
                ingested_at: Some(now),
                source: source_value,
                parent_event_id: parent_event_id.clone(),
                correlation_id: correlation_id.clone(),
                channel: Channel::Transcript,
                origin: Some(Origin::Replay),
                payload,
            };
            projection.apply(&copied_event);
        }

        // 2. Copy the projected messages created at or before the boundary
        //    event's timestamp (keeping `message_search` in sync).
        if let Some(cutoff) = cutoff_time {
            let message_rows = sqlx::query(
                "SELECT id, seq, local_id, role, content, created_at, invoked_at, delivery_state \
                 FROM messages WHERE session_id = ? AND created_at <= ? ORDER BY seq ASC, id ASC",
            )
            .bind(source_id)
            .bind(cutoff)
            .fetch_all(&mut *tx)
            .await?;

            for row in &message_rows {
                let old_message_id: String = row.try_get("id")?;
                let seq: i64 = row.try_get("seq")?;
                let local_id: Option<String> = row.try_get("local_id")?;
                let role: Option<String> = row.try_get("role")?;
                let content_raw: String = row.try_get("content")?;
                let created_at: i64 = row.try_get("created_at")?;
                let invoked_at: Option<i64> = row.try_get("invoked_at")?;
                let delivery_state: String = row.try_get("delivery_state")?;

                let new_message_id = fork_message_id(&new_session_id, &old_message_id);
                sqlx::query(
                    "INSERT INTO messages (id, session_id, seq, local_id, role, content, created_at, invoked_at, delivery_state) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(&new_message_id)
                .bind(&new_session_id)
                .bind(seq)
                .bind(&local_id)
                .bind(&role)
                .bind(&content_raw)
                .bind(created_at)
                .bind(invoked_at)
                .bind(&delivery_state)
                .execute(&mut *tx)
                .await?;

                let content: Value = serde_json::from_str(&content_raw)?;
                let search_text = extract_searchable_text(&content);
                write_search_row(&mut tx, &new_session_id, &new_message_id, seq, &search_text)
                    .await?;
            }
        }

        // 3. Insert the forked session row + its epoch-0 head row.
        let inserted = sqlx::query(
            "INSERT INTO sessions \
             (id, namespace, machine_id, tag, agent, model, cwd, status, title, title_locked, permission_mode, interaction_mode, metadata, epoch, last_seq, last_event_at, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)",
        )
        .bind(&new_session_id)
        .bind(&source.namespace)
        .bind(&source.machine_id)
        .bind(&tag_value)
        .bind(&source.agent)
        .bind(&source.model)
        .bind(&source.cwd)
        .bind(&source.title)
        .bind(if source.title_locked { 1_i8 } else { 0_i8 })
        .bind(&source.permission_mode)
        .bind(&source.interaction_mode)
        .bind(&metadata_json)
        .bind(upto)
        .bind(last_event_at)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
                return Err(StoreError::Conflict(format!(
                    "session id already exists: {new_session_id}"
                )));
            }
            Err(err) => return Err(err.into()),
        }

        sqlx::query(
            "INSERT INTO session_event_heads (session_id, epoch, last_seq) VALUES (?, 0, ?)",
        )
        .bind(&new_session_id)
        .bind(upto)
        .execute(&mut *tx)
        .await?;

        crate::session_state::save_projection_in_tx(&mut tx, &new_session_id, &projection, now)
            .await?;

        tx.commit().await?;

        Ok(SessionRow {
            id: new_session_id,
            namespace: source.namespace,
            machine_id: source.machine_id,
            tag: tag_value,
            agent: source.agent,
            model: source.model,
            cwd: source.cwd,
            status: "active".to_string(),
            title: source.title,
            title_locked: source.title_locked,
            pinned: false,
            pinned_at: None,
            permission_mode: source.permission_mode,
            interaction_mode: source.interaction_mode,
            metadata: Some(metadata),
            epoch: 0,
            last_seq: upto,
            last_event_at,
            created_at: now,
            updated_at: now,
        })
    }

    /// Rewind a session: advance its `epoch` by one and reset `last_seq` to 0.
    ///
    /// `to_seq` must satisfy `0 <= to_seq <= last_seq` (current epoch);
    /// otherwise `StoreError::InvalidEvent`. `to_seq` is a validation/semantic
    /// boundary: the new epoch starts empty (the runner restarts the session
    /// from scratch), and the old epoch's `session_events` rows stay in place
    /// for audit — `list_events` only reads the current epoch, so cursors from
    /// the previous epoch get `snapshot_required(epoch_changed)`. No hub
    /// event is appended here; callers broadcast `hub.snapshot-required`.
    pub async fn rewind_session(&self, session_id: &str, to_seq: i64) -> Result<SessionRow> {
        let mut tx = self.pool.begin().await?;
        let select_sql = format!("SELECT {SESSION_COLUMNS} FROM sessions WHERE id = ? FOR UPDATE");
        let row = sqlx::query(sqlx::AssertSqlSafe(select_sql))
            .bind(session_id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            return Err(StoreError::SessionNotFound(session_id.to_string()));
        };
        let mut session = row_to_session(&row)?;

        if to_seq < 0 || to_seq > session.last_seq {
            return Err(StoreError::InvalidEvent(format!(
                "to_seq out of range: {to_seq} (session last_seq {})",
                session.last_seq
            )));
        }

        let now = now_ms();
        sqlx::query(
            "UPDATE sessions SET epoch = epoch + 1, last_seq = 0, updated_at = ? WHERE id = ?",
        )
        .bind(now)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
        // The new epoch starts empty: drop the projection so snapshot state and
        // the event log agree after rewind.
        crate::session_state::delete_projection_in_tx(&mut tx, session_id).await?;
        tx.commit().await?;

        session.epoch += 1;
        session.last_seq = 0;
        session.updated_at = now;
        Ok(session)
    }
}
