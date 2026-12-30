//! Session fork and rewind (M3 B5).
//!
//! Fork clones a source session row, its current-epoch event log up to an
//! optional boundary `seq` (`upto_seq`) and its projected messages (plus the
//! `message_search` index) into a fresh session in the same namespace — or
//! up to a message: what came before it. All of it happens in one
//! transaction under a `SELECT ... FOR UPDATE` lock on the source session.
//!
//! Rewind takes the session back to an event: it advances to a new epoch that
//! holds the events up to that one again (as history, under ids of their own —
//! an event id is unique per session), and the live log continues from there.
//! Nothing is deleted: the old epoch keeps every event for audit, and
//! `list_events` only ever reads the current epoch. Clients holding a cursor
//! from the old epoch get `snapshot_required(epoch_changed)`.

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use sqlx::{MySqlConnection, Row};

use berry_protocol::{BerryEvent, BerryEventPayload, Channel, EventSource, Origin};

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
///
/// Not kept: the agent's own session id the source runs on, and the
/// conversation kept to tell an agent — the fork begins a native session of
/// its own, and the hub keeps a seed of its own for it.
fn fork_metadata(source: Option<&Value>, source_id: &str, upto: i64, agent: &str) -> Value {
    let mut map = match source {
        Some(Value::Object(existing)) => existing.clone(),
        Some(other) if !other.is_null() => {
            let mut map = Map::new();
            map.insert("sourceMetadata".to_string(), other.clone());
            map
        }
        _ => Map::new(),
    };
    map.remove(berry_protocol::native_session_metadata_key(agent).as_str());
    map.remove("seedHistory");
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
    ///
    /// The new session row copies the source's namespace, machine, agent,
    /// model, cwd, title (+ lock), modes; `status = active`, `epoch = 0`,
    /// `last_seq = upto_seq`; metadata is [`fork_metadata`]. The forked
    /// session's `session_state` projection is rebuilt by folding the copied
    /// events (origin = replay). No queue rows, read state or tombstones are
    /// copied. Not the agent's own session id: the fork begins a native
    /// session of its own, as a session with a history it did not run has.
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
        self.fork_with_cut(source_id, new_id, Cut::AtSeq(upto_seq), tag, max_events)
            .await
    }

    /// Where a message cuts a conversation: it and everything after it leave.
    ///
    /// The rows from the message's own [`MessageCut::from_seq`] on leave, and
    /// with them the events of the turn it is part of — its own when it is a
    /// prompt, else the nearest prompt before it ([`MessageCut::prompt`]), so
    /// that the log and the rows say the same thing afterwards. A prompt that
    /// has not run leaves nothing behind it in the log. `MessageNotFound`
    /// when the session has no such message (by id or by local id).
    pub async fn cut_before_message(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<MessageCut> {
        let boundary: Option<(i64, Option<String>)> = sqlx::query_as(
            "SELECT seq, role FROM messages \
             WHERE session_id = ? AND (id = ? OR local_id = ?) ORDER BY seq DESC LIMIT 1",
        )
        .bind(session_id)
        .bind(message_id)
        .bind(message_id)
        .fetch_optional(&self.pool)
        .await?;
        let Some((from_seq, role)) = boundary else {
            return Err(StoreError::MessageNotFound(message_id.to_string()));
        };
        let prompt: Option<(i64, Option<i64>, Option<String>)> = if role.as_deref() == Some("user")
        {
            sqlx::query_as(
                "SELECT created_at, invoked_at, local_id FROM messages WHERE session_id = ? AND seq = ?",
            )
            .bind(session_id)
            .bind(from_seq)
            .fetch_optional(&self.pool)
            .await?
        } else {
            sqlx::query_as(
                "SELECT created_at, invoked_at, local_id FROM messages \
                 WHERE session_id = ? AND role = 'user' AND seq < ? ORDER BY seq DESC LIMIT 1",
            )
            .bind(session_id)
            .bind(from_seq)
            .fetch_optional(&self.pool)
            .await?
        };
        Ok(MessageCut {
            from_seq,
            prompt: prompt.map(|(created_at, invoked_at, local_id)| PromptCut {
                created_at,
                invoked_at,
                local_id,
            }),
        })
    }

    /// The first event of the turn a prompt started, in the session's
    /// current epoch: the events before that seq are what came before the
    /// prompt.
    ///
    /// Found by the instant the agent took it when the log has it — the
    /// row's `invokedAt` is the stamp of the runner's own `turn.started` —
    /// else by time: before both instants, because rows are stamped by the
    /// hub's clock and a runner's events by the runner's. A `turn.started`
    /// that by time precedes the prompt's row is the prompt's own, from a
    /// runner whose clock is behind, and the `prompt.consumed` markers the
    /// hub wrote for this prompt are its own as well. `last_seq + 1` when
    /// every event of the epoch came before the prompt.
    pub async fn prompt_turn_first_seq(
        &self,
        session_id: &str,
        epoch: i64,
        prompt: &PromptCut,
    ) -> Result<i64> {
        let taken: Option<i64> = match prompt.invoked_at {
            Some(at) => sqlx::query_scalar(
                "SELECT MIN(seq) FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND event_type = 'turn.started' AND `timestamp` = ?",
            )
            .bind(session_id)
            .bind(epoch)
            .bind(at)
            .fetch_one(&self.pool)
            .await?,
            None => None,
        };
        let mut first = match taken {
            Some(seq) => seq,
            None => {
                let until = prompt
                    .invoked_at
                    .map_or(prompt.created_at, |at| at.min(prompt.created_at));
                let before: i64 = sqlx::query_scalar(
                    "SELECT COALESCE(MAX(seq), 0) FROM session_events \
                     WHERE session_id = ? AND epoch = ? AND `timestamp` < ?",
                )
                .bind(session_id)
                .bind(epoch)
                .bind(until)
                .fetch_one(&self.pool)
                .await?;
                let mut first = before + 1;
                while first > 0 {
                    let event_type: Option<String> = sqlx::query_scalar(
                        "SELECT event_type FROM session_events WHERE session_id = ? AND epoch = ? AND seq = ?",
                    )
                    .bind(session_id)
                    .bind(epoch)
                    .bind(first - 1)
                    .fetch_optional(&self.pool)
                    .await?
                    .flatten();
                    if event_type.as_deref() == Some("turn.started") {
                        first -= 1;
                    } else {
                        break;
                    }
                }
                first
            }
        };
        if let Some(local_id) = prompt.local_id.as_deref().filter(|id| !id.is_empty()) {
            while first > 0 {
                let marker: Option<(String, Option<String>)> = sqlx::query_as(
                    "SELECT event_type, JSON_UNQUOTE(JSON_EXTRACT(payload, '$.localId')) FROM session_events \
                     WHERE session_id = ? AND epoch = ? AND seq = ?",
                )
                .bind(session_id)
                .bind(epoch)
                .bind(first - 1)
                .fetch_optional(&self.pool)
                .await?;
                match marker {
                    Some((event_type, Some(marker_id)))
                        if event_type == "prompt.consumed" && marker_id == local_id =>
                    {
                        first -= 1;
                    }
                    _ => break,
                }
            }
        }
        Ok(first)
    }

    /// Fork a session with what came before a message: the events up to
    /// `to_seq` (one less than [`Store::prompt_turn_first_seq`] says for the
    /// message's prompt, when it had a turn) and the rows before `from_seq`
    /// ([`MessageCut`]), a prompt that has not run left out with the
    /// message. As [`Store::fork_session_with_limit`] otherwise, and refused
    /// the same way when too many events would be copied.
    pub async fn fork_session_at_message(
        &self,
        source_id: &str,
        new_id: Option<String>,
        to_seq: i64,
        from_seq: i64,
        tag: Option<&str>,
        max_events: Option<usize>,
    ) -> Result<SessionRow> {
        self.fork_with_cut(
            source_id,
            new_id,
            Cut::AtMessage { to_seq, from_seq },
            tag,
            max_events,
        )
        .await
    }

    async fn fork_with_cut(
        &self,
        source_id: &str,
        new_id: Option<String>,
        cut: Cut,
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

        // Where the copy ends: an event, or the message it is cut before.
        let (upto, rows_before) = match cut {
            Cut::AtSeq(upto) => (upto.unwrap_or(source.last_seq), None),
            Cut::AtMessage { to_seq, from_seq } => (to_seq, Some(from_seq)),
        };
        if upto < 0 || upto > source.last_seq {
            return Err(StoreError::InvalidEvent(format!(
                "fork boundary out of range: {upto} (source last_seq {})",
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
        if let Some(max_events) = max_events {
            let count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM session_events WHERE session_id = ? AND epoch = ? AND seq <= ?",
            )
            .bind(source_id)
            .bind(source.epoch)
            .bind(upto)
            .fetch_one(&mut *tx)
            .await?;
            if count > max_events as i64 {
                return Err(StoreError::ForkTooLarge(format!(
                    "fork would copy {count} events (limit {max_events})"
                )));
            }
        }

        let metadata = fork_metadata(
            source.metadata.as_ref(),
            source_id,
            upto,
            source.agent.as_deref().unwrap_or_default(),
        );
        let metadata_json = serde_json::to_string(&metadata)?;
        let tag_value = match tag {
            Some(t) => Some(t.to_string()),
            None => source.tag.clone(),
        };

        // 1. The current-epoch events at or before the boundary, as history.
        let mut projection = SessionStateProjection::default();
        {
            let mode = projection.mode.get_or_insert_default();
            mode.permission_mode = source.permission_mode.clone();
            mode.interaction_mode = source.interaction_mode.clone();
        }
        let last_event_at = if upto > 0 {
            replay_events(
                &mut tx,
                (source_id, source.epoch),
                (&new_session_id, 0),
                upto,
                None,
                &mut projection,
                now,
            )
            .await?
        } else {
            None
        };

        // 2. The projected messages of that part of the conversation: before
        //    the message cut at (a prompt that has not run is not history),
        //    else up to the last copied event's time.
        let cutoff_time = match rows_before {
            Some(_) => None,
            None => last_event_at,
        };
        let mut last_user_message_at: Option<i64> = None;
        if rows_before.is_some() || cutoff_time.is_some() {
            let message_rows = if let Some(from_seq) = rows_before {
                sqlx::query(
                    "SELECT id, seq, local_id, role, content, created_at, invoked_at, delivery_state \
                     FROM messages \
                     WHERE session_id = ? AND seq < ? AND NOT (role = 'user' AND invoked_at IS NULL) \
                     ORDER BY seq ASC, id ASC",
                )
                .bind(source_id)
                .bind(from_seq)
                .fetch_all(&mut *tx)
                .await?
            } else {
                sqlx::query(
                    "SELECT id, seq, local_id, role, content, created_at, invoked_at, delivery_state \
                     FROM messages WHERE session_id = ? AND created_at <= ? ORDER BY seq ASC, id ASC",
                )
                .bind(source_id)
                .bind(cutoff_time)
                .fetch_all(&mut *tx)
                .await?
            };

            for row in &message_rows {
                let old_message_id: String = row.try_get("id")?;
                let seq: i64 = row.try_get("seq")?;
                let local_id: Option<String> = row.try_get("local_id")?;
                let role: Option<String> = row.try_get("role")?;
                let content_raw: String = row.try_get("content")?;
                let created_at: i64 = row.try_get("created_at")?;
                let invoked_at: Option<i64> = row.try_get("invoked_at")?;
                let delivery_state: String = row.try_get("delivery_state")?;

                if role.as_deref() == Some("user") {
                    last_user_message_at =
                        Some(last_user_message_at.map_or(created_at, |at| at.max(created_at)));
                }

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

        // 3. The forked session row + its epoch-0 head row.
        let transcript_sql = format!(
            "SELECT COALESCE(MAX(seq), 0) FROM session_events WHERE session_id = ? AND epoch = 0 AND event_type IN ({})",
            crate::events::content_event_types_sql()
        );
        let transcript_seq: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(transcript_sql))
            .bind(&new_session_id)
            .fetch_one(&mut *tx)
            .await?;
        let inserted = sqlx::query(
            "INSERT INTO sessions \
             (id, namespace, machine_id, tag, agent, model, cwd, status, title, title_locked, permission_mode, interaction_mode, global_pinned, reasoning_effort, native_session_id, native_session_agent, metadata, epoch, last_seq, transcript_seq, last_event_at, last_user_message_at, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 0, ?, ?, ?, ?, ?, ?)",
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
        .bind(if source.global_pinned { 1_i8 } else { 0_i8 })
        .bind(&source.reasoning_effort)
        .bind(&metadata_json)
        .bind(upto)
        .bind(transcript_seq)
        .bind(last_event_at)
        .bind(last_user_message_at)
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
        crate::session_state::replace_tool_records_in_tx(
            &mut tx,
            &new_session_id,
            &projection.tools,
        )
        .await?;
        crate::checkpoints::record_epoch_cut_in_tx(
            &mut tx,
            &crate::checkpoints::EpochCutRow {
                session_id: new_session_id.clone(),
                epoch: 0,
                parent_session_id: source.id.clone(),
                parent_epoch: source.epoch,
                cutoff_seq: upto,
                operation: "fork".to_string(),
                created_at: now,
            },
        )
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
            global_pinned: source.global_pinned,
            reasoning_effort: source.reasoning_effort,
            native_session_id: None,
            native_session_agent: None,
            metadata: Some(metadata),
            epoch: 0,
            last_seq: upto,
            transcript_seq,
            last_event_at,
            last_user_message_at,
            created_at: now,
            updated_at: now,
        })
    }

    /// Take a session back to an event: the session moves to its next epoch,
    /// which holds the current epoch's events up to `to_seq` again — as
    /// history, with every field but the event id kept, since an event id
    /// belongs to one session once — and the live log goes on from
    /// `last_seq = to_seq`. The session's state projection is rebuilt from
    /// those events, so what a snapshot shows agrees with the log.
    ///
    /// `to_seq` must satisfy `0 <= to_seq <= last_seq` (current epoch), else
    /// `StoreError::InvalidEvent`. Nothing is deleted: the old epoch's rows
    /// stay for audit and `list_events` only reads the current one. What the
    /// session keeps of its projected messages is the caller's to cut. No hub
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
        let new_epoch = session.epoch + 1;
        let mut projection = SessionStateProjection::default();
        {
            let mode = projection.mode.get_or_insert_default();
            mode.permission_mode = session.permission_mode.clone();
            mode.interaction_mode = session.interaction_mode.clone();
        }
        let last_event_at = if to_seq > 0 {
            replay_events(
                &mut tx,
                (session_id, session.epoch),
                (session_id, new_epoch),
                to_seq,
                Some(new_epoch),
                &mut projection,
                now,
            )
            .await?
        } else {
            None
        };

        let transcript_sql = format!(
            "SELECT COALESCE(MAX(seq), 0) FROM session_events WHERE session_id = ? AND epoch = ? AND event_type IN ({})",
            crate::events::content_event_types_sql()
        );
        let transcript_seq: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(transcript_sql))
            .bind(session_id)
            .bind(new_epoch)
            .fetch_one(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE sessions SET epoch = ?, last_seq = ?, transcript_seq = ?, last_event_at = COALESCE(?, last_event_at), updated_at = ? WHERE id = ?",
        )
        .bind(new_epoch)
        .bind(to_seq)
        .bind(transcript_seq)
        .bind(last_event_at)
        .bind(now)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
        // A new epoch numbers content from 0 again: a read watermark from the
        // old epoch above the new content head would make every later
        // transcript change look read. Keep it inside the new epoch's space;
        // clear (to_seq=0) lands it at 0.
        sqlx::query(
            "UPDATE session_read_state SET \
               version = GREATEST(version + 1, ? * 1000000000 + 2), \
               last_read_seq = LEAST(last_read_seq, ?) \
             WHERE session_id = ?",
        )
        .bind(new_epoch)
        .bind(transcript_seq)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO session_event_heads (session_id, epoch, last_seq) VALUES (?, ?, ?) \
             ON DUPLICATE KEY UPDATE last_seq = VALUES(last_seq)",
        )
        .bind(session_id)
        .bind(new_epoch)
        .bind(to_seq)
        .execute(&mut *tx)
        .await?;
        crate::session_state::delete_projection_in_tx(&mut tx, session_id).await?;
        crate::checkpoints::delete_session_checkpoint_in_tx(&mut tx, session_id).await?;
        crate::session_state::save_projection_in_tx(&mut tx, session_id, &projection, now).await?;
        crate::session_state::replace_tool_records_in_tx(&mut tx, session_id, &projection.tools)
            .await?;
        crate::checkpoints::record_epoch_cut_in_tx(
            &mut tx,
            &crate::checkpoints::EpochCutRow {
                session_id: session_id.to_string(),
                epoch: new_epoch,
                parent_session_id: session_id.to_string(),
                parent_epoch: session.epoch,
                cutoff_seq: to_seq,
                operation: "rewind".to_string(),
                created_at: now,
            },
        )
        .await?;
        tx.commit().await?;

        session.epoch = new_epoch;
        session.last_seq = to_seq;
        session.transcript_seq = transcript_seq;
        session.updated_at = now;
        Ok(session)
    }

    /// The timestamp of the last event kept by a rewind to `to_seq` in
    /// `epoch` — the same value [`Store::rewind_session`] folds through its
    /// replay, for a caller that cuts the projected messages to match it.
    /// `None` when there is no event to keep (`to_seq <= 0`).
    pub async fn event_timestamp_upto(
        &self,
        session_id: &str,
        epoch: i64,
        to_seq: i64,
    ) -> Result<Option<i64>> {
        if to_seq <= 0 {
            return Ok(None);
        }
        let timestamp: Option<i64> = sqlx::query_scalar(
            "SELECT `timestamp` FROM session_events \
             WHERE session_id = ? AND epoch = ? AND seq <= ? \
             ORDER BY seq DESC LIMIT 1",
        )
        .bind(session_id)
        .bind(epoch)
        .bind(to_seq)
        .fetch_optional(&self.pool)
        .await?;
        Ok(timestamp)
    }
}

/// Where a fork's copy ends.
enum Cut {
    /// At an event: it and every event before it, and the messages created
    /// up to its time.
    AtSeq(Option<i64>),
    /// Before a message: the events up to `to_seq`, and the rows before
    /// `from_seq` — the message itself and what follows are left out.
    AtMessage { to_seq: i64, from_seq: i64 },
}

/// A prompt a conversation is cut at, as the hub's rows state it.
#[derive(Debug, Clone)]
pub struct PromptCut {
    /// When the prompt was written — the hub's clock.
    pub created_at: i64,
    /// When the agent took it, when it did: the stamp of the runner's own
    /// `turn.started`.
    pub invoked_at: Option<i64>,
    /// The page's own id of the prompt, which the hub's markers carry.
    pub local_id: Option<String>,
}

/// Where a message cuts a conversation: it and everything after it leave.
#[derive(Debug, Clone)]
pub struct MessageCut {
    /// The message's own row: the rows from this seq on leave.
    pub from_seq: i64,
    /// The prompt whose turn the message is part of — itself when it is a
    /// prompt, else the nearest one before it — so that the turn's events
    /// leave with it. `None` when no prompt precedes it.
    pub prompt: Option<PromptCut>,
}

/// The id a copied event takes when it is replayed into the session it
/// already belongs to (a rewind): an event id is unique per session, so the
/// copy carries the epoch it was replayed into, after as much of the original
/// id as the column has room for.
fn replayed_id(event_id: &str, epoch: i64) -> String {
    /// `session_events.event_id` is `VARCHAR(128)`.
    const EVENT_ID_MAX: usize = 128;
    let suffix = format!(":r{epoch}");
    if event_id.len() + suffix.len() <= EVENT_ID_MAX {
        return format!("{event_id}{suffix}");
    }
    // Too long to carry the suffix whole: keep what fits and add a digest of
    // the whole id, so two long ids that share a prefix stay apart.
    const DIGEST_CHARS: usize = 12;
    let keep = char_boundary_at_most(event_id, EVENT_ID_MAX - DIGEST_CHARS - 1);
    let digest = hex::encode(Sha256::digest(format!("{epoch}:{event_id}").as_bytes()));
    format!("{}:{}", &event_id[..keep], &digest[..DIGEST_CHARS])
}

/// The largest char boundary of `text` that is at most `max` bytes.
fn char_boundary_at_most(text: &str, max: usize) -> usize {
    let mut end = text.len().min(max);
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    end
}

/// Copy the events of `from`'s log at or before `upto_seq` into `to`'s, as
/// history: same `seq`, `timestamp` and payload, `origin = replay`, written
/// now. `rekey` is the epoch the copy is written under when source and target
/// are one session (see [`replayed_id`]). Each copied event is folded into
/// `projection`, so it matches the log as copied. Answers the timestamp of
/// the last event copied, `None` when there was none.
async fn replay_events(
    conn: &mut MySqlConnection,
    from: (&str, i64),
    to: (&str, i64),
    upto_seq: i64,
    rekey: Option<i64>,
    projection: &mut SessionStateProjection,
    now: i64,
) -> Result<Option<i64>> {
    let event_rows = sqlx::query(
        "SELECT seq, event_id, schema_version, event_type, turn_id, channel, source_seq, `timestamp`, source_json, parent_event_id, correlation_id, payload \
         FROM session_events WHERE session_id = ? AND epoch = ? AND seq <= ? ORDER BY seq ASC",
    )
    .bind(from.0)
    .bind(from.1)
    .bind(upto_seq)
    .fetch_all(&mut *conn)
    .await?;

    /// An event as it is copied: every column the copy writes.
    struct Copied {
        seq: i64,
        event_id: String,
        schema_version: u16,
        event_type: String,
        turn_id: Option<String>,
        channel: String,
        source_seq: Option<i64>,
        timestamp: i64,
        source_json: Option<String>,
        parent_event_id: Option<String>,
        correlation_id: Option<String>,
        payload: String,
    }

    let mut copied: Vec<Copied> = Vec::with_capacity(event_rows.len());
    for row in &event_rows {
        let event_id: String = row.try_get("event_id")?;
        let schema_version: u16 = row.try_get("schema_version")?;
        copied.push(Copied {
            seq: row.try_get("seq")?,
            event_id: match rekey {
                Some(epoch) => replayed_id(&event_id, epoch),
                None => event_id,
            },
            schema_version,
            event_type: row.try_get("event_type")?,
            turn_id: row.try_get("turn_id")?,
            channel: row.try_get("channel")?,
            source_seq: row.try_get("source_seq")?,
            timestamp: row.try_get("timestamp")?,
            source_json: row.try_get("source_json")?,
            parent_event_id: row.try_get("parent_event_id")?,
            correlation_id: row.try_get("correlation_id")?,
            payload: row.try_get("payload")?,
        });
    }

    // The copies go in a few statements, not one each: a long session holds
    // tens of thousands of events. A statement carries at most so many rows,
    // and at most so much of them.
    const INSERT_ROWS: usize = 200;
    const INSERT_BYTES: usize = 4 * 1024 * 1024;
    let mut at = 0;
    while at < copied.len() {
        let mut end = at;
        let mut bytes = 0usize;
        while end < copied.len() && end - at < INSERT_ROWS {
            bytes += copied[end].payload.len() + 96;
            end += 1;
            if bytes > INSERT_BYTES {
                break;
            }
        }
        let mut insert = sqlx::QueryBuilder::<sqlx::MySql>::new(
            "INSERT INTO session_events \
             (session_id, epoch, seq, event_id, schema_version, event_type, turn_id, channel, origin, source_seq, `timestamp`, \
              ingested_at, source_json, parent_event_id, correlation_id, payload) ",
        );
        insert.push_values(&copied[at..end], |mut b, event| {
            b.push_bind(to.0)
                .push_bind(to.1)
                .push_bind(event.seq)
                .push_bind(&event.event_id)
                .push_bind(event.schema_version)
                .push_bind(&event.event_type)
                .push_bind(&event.turn_id)
                .push_bind(&event.channel)
                .push_bind("replay")
                .push_bind(event.source_seq)
                .push_bind(event.timestamp)
                .push_bind(now)
                .push_bind(&event.source_json)
                .push_bind(&event.parent_event_id)
                .push_bind(&event.correlation_id)
                .push_bind(&event.payload);
        });
        insert.build().execute(&mut *conn).await?;
        at = end;
    }

    let mut last_event_at = None;
    for event in &copied {
        last_event_at = Some(event.timestamp);

        // Fold the copied event into the projection so the state matches the
        // log as copied (origin = replay).
        let payload: BerryEventPayload = serde_json::from_str(&event.payload)?;
        let source_value: EventSource = event
            .source_json
            .as_deref()
            .filter(|raw| !raw.is_empty())
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default();
        let copied_event = BerryEvent {
            schema_version: event.schema_version,
            event_id: event.event_id.clone(),
            session_id: to.0.to_string(),
            turn_id: event.turn_id.clone(),
            epoch: Some(to.1),
            seq: Some(event.seq),
            timestamp: event.timestamp,
            source_seq: event.source_seq,
            ingested_at: Some(now),
            source: source_value,
            parent_event_id: event.parent_event_id.clone(),
            correlation_id: event.correlation_id.clone(),
            channel: Channel::Transcript,
            origin: Some(Origin::Replay),
            payload,
        };
        projection.apply(&copied_event);
    }
    Ok(last_event_at)
}
