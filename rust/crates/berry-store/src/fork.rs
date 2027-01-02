//! Session fork and rewind (M3 B5 / Berry 2.2 `W1-03` zero-copy).
//!
//! Fork clones a source session row and its projected messages (plus the
//! `message_search` index) into a fresh session in the same namespace — or up
//! to a message: what came before it — and records one logical lineage cut in
//! `session_epoch_cuts` for the source current-epoch event prefix up to the
//! boundary `seq` (`upto_seq`). No historical `session_events` rows are
//! copied; readers stitch the ancestor prefix through [`crate::lineage`].
//! Everything happens in one transaction under `SELECT ... FOR UPDATE` on
//! the source session.
//!
//! Rewind takes the session back to an event: it advances to a new epoch whose
//! `session_epoch_cuts` pointer inherits the old epoch's prefix up to
//! `to_seq` (same field semantics, with event ids re-keyed for the new epoch
//! on read), and the live log continues from there. Nothing is deleted: the
//! old epoch keeps every event for audit, and `list_events` only ever reads
//! the logical current epoch. Clients holding a cursor from the old epoch get
//! `snapshot_required(epoch_changed)`. Old physically-copied rows plus a cut
//! pointer remain readable through the same resolver.

use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use sqlx::{MySqlConnection, Row};

use crate::lineage::load_lineage_segments;
use crate::lineage_tx::{
    count_events_upto_in_conn, max_content_seq_upto_in_conn, timestamp_upto_in_conn,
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

/// Fold the logical events of `(target_sid, target_epoch)` up to `cap` into a
/// fresh projection starting from the session mode columns. The target cut row
/// must already be recorded so lineage resolution sees the target epoch.
async fn fold_projection_in_conn(
    conn: &mut MySqlConnection,
    permission_mode: Option<&str>,
    interaction_mode: Option<&str>,
    target_sid: &str,
    target_epoch: i64,
    cap: i64,
) -> Result<SessionStateProjection> {
    const BATCH: i64 = 500;
    // `projection_affected` no-ops: timeline-only payloads are skipped at the
    // SQL level so a 50K streaming-delta fork/rewind does not deserialize
    // thousands of events just to ignore them.
    const IGNORED_TYPES: &str = "'session.title.changed','message.snapshot','message.delta',\
        'message.settled','thinking.snapshot','thinking.delta','thinking.settled',\
        'session.tasks.changed','unknown'";
    let mut projection = SessionStateProjection::default();
    {
        let mode = projection.mode.get_or_insert_default();
        mode.permission_mode = permission_mode.map(str::to_string);
        mode.interaction_mode = interaction_mode.map(str::to_string);
    }
    if cap <= 0 {
        return Ok(projection);
    }
    let segments = load_lineage_segments(&mut *conn, target_sid, target_epoch, cap).await?;
    // Fast path: no projection-affecting event in the cut at all (a pure
    // streaming-delta session) — skip scanning the log for the fold.
    let affects_sql = format!(
        "SELECT EXISTS(SELECT 1 FROM session_events \
         FORCE INDEX (idx_session_events_session_epoch_type_seq) \
         WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
           AND event_type NOT IN ({IGNORED_TYPES}) LIMIT 1)"
    );
    let mut any_affecting = false;
    for segment in &segments {
        let found: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(affects_sql.clone()))
            .bind(&segment.session_id)
            .bind(segment.epoch)
            .bind(segment.low_exclusive)
            .bind(segment.high_inclusive)
            .fetch_one(&mut *conn)
            .await?;
        if found != 0 {
            any_affecting = true;
            break;
        }
    }
    if !any_affecting {
        return Ok(projection);
    }
    let mut after = 0i64;
    for segment in &segments {
        let mut lower = after.max(segment.low_exclusive);
        while lower < segment.high_inclusive {
            let sql = format!(
                "SELECT event_id, schema_version, session_id, turn_id, epoch, seq, `timestamp`, \
                        source_seq, ingested_at, source_json, channel, origin, parent_event_id, \
                        correlation_id, payload \
                 FROM session_events \
                 WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                   AND event_type NOT IN ({IGNORED_TYPES}) \
                 ORDER BY seq ASC LIMIT {BATCH}"
            );
            let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(&segment.session_id)
                .bind(segment.epoch)
                .bind(lower)
                .bind(segment.high_inclusive)
                .fetch_all(&mut *conn)
                .await?;
            if rows.is_empty() {
                break;
            }
            let len = rows.len() as i64;
            for row in &rows {
                let event = segment.map_event(row, target_sid, target_epoch)?;
                if let Some(seq) = event.seq {
                    lower = lower.max(seq);
                }
                projection.apply(&event);
            }
            if len < BATCH {
                break;
            }
        }
        after = after.max(segment.high_inclusive);
    }
    Ok(projection)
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
    /// The forked epoch reads its historical prefix through a zero-copy
    /// `session_epoch_cuts` pointer (`child epoch 0 -> source epoch,
    /// cutoff_seq = upto_seq`): no event rows are copied. Reads present the
    /// inherited events under the child session/epoch with their original
    /// `event_id`, `seq`, `timestamp`, `turn_id`, `channel`, `source_seq`,
    /// `source_json`, `parent_event_id`, `correlation_id` and `payload`,
    /// `origin = "replay"` and `ingested_at = now` (the fork time). The new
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
    /// session's `session_state` projection is cloned from the source state at
    /// its tail (or folded from the logical cut for a truncated fork). No
    /// queue rows, read state or tombstones are copied. Not the agent's own
    /// session id: the fork begins a native session of its own, as a session
    /// with a history it did not run has.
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
        let mut conn = self.pool.acquire().await?;
        let session_cap = crate::lineage::session_epoch_cap(&mut conn, session_id).await?;
        let cap = crate::lineage::epoch_max_seq(&mut conn, session_id, epoch, session_cap).await?;
        let segments = load_lineage_segments(&mut conn, session_id, epoch, cap).await?;
        let taken: Option<i64> = match prompt.invoked_at {
            Some(at) => {
                let mut min: Option<i64> = None;
                for segment in &segments {
                    let row: Option<i64> = sqlx::query_scalar(
                        "SELECT MIN(seq) FROM session_events \
                         WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? \
                           AND event_type = 'turn.started' AND `timestamp` = ?",
                    )
                    .bind(&segment.session_id)
                    .bind(segment.epoch)
                    .bind(segment.low_exclusive)
                    .bind(segment.high_inclusive)
                    .bind(at)
                    .fetch_one(&mut *conn)
                    .await?;
                    if let Some(seq) = row {
                        min = Some(min.map_or(seq, |cur| cur.min(seq)));
                    }
                }
                min
            }
            None => None,
        };
        let mut first = match taken {
            Some(seq) => seq,
            None => {
                let until = prompt
                    .invoked_at
                    .map_or(prompt.created_at, |at| at.min(prompt.created_at));
                let mut before = 0i64;
                for segment in &segments {
                    let v: i64 = sqlx::query_scalar(
                        "SELECT CAST(COALESCE(MAX(seq), 0) AS SIGNED) FROM session_events \
                         WHERE session_id = ? AND epoch = ? AND seq > ? AND seq <= ? AND `timestamp` < ?",
                    )
                    .bind(&segment.session_id)
                    .bind(segment.epoch)
                    .bind(segment.low_exclusive)
                    .bind(segment.high_inclusive)
                    .bind(until)
                    .fetch_one(&mut *conn)
                    .await?;
                    before = before.max(v);
                }
                let mut first = before + 1;
                while first > 0 {
                    let Some(event) = crate::lineage_tx::event_at_seq_in_conn(
                        &mut conn,
                        session_id,
                        epoch,
                        cap,
                        first - 1,
                    )
                    .await?
                    else {
                        break;
                    };
                    if event.payload.type_name() == "turn.started" {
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
                let Some(event) = crate::lineage_tx::event_at_seq_in_conn(
                    &mut conn,
                    session_id,
                    epoch,
                    cap,
                    first - 1,
                )
                .await?
                else {
                    break;
                };
                if event.payload.type_name() != "prompt.consumed" {
                    break;
                }
                let value = serde_json::to_value(&event.payload)?;
                let marker_id = value.get("localId").and_then(Value::as_str);
                if marker_id == Some(local_id) {
                    first -= 1;
                } else {
                    break;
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
            let count = count_events_upto_in_conn(&mut tx, source_id, source.epoch, upto).await?;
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

        // 1. Zero-copy lineage pointer: the child epoch 0 inherits the source
        //    current epoch's prefix up to `upto` without copying any events.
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
        let last_event_at = if upto > 0 {
            timestamp_upto_in_conn(&mut tx, source_id, source.epoch, upto).await?
        } else {
            None
        };
        // Projection: at the source tail clone the persisted parent state
        // (O(projection), no event scan); for a truncated fork fold only the
        // logical child epoch through the cut.
        let projection = if upto == source.last_seq
            && let Some(mut cloned) =
                crate::session_state::load_projection_snapshot_in_tx(&mut tx, source_id).await?
        {
            let mode = cloned.mode.get_or_insert_default();
            mode.permission_mode = source.permission_mode.clone();
            mode.interaction_mode = source.interaction_mode.clone();
            cloned
        } else {
            fold_projection_in_conn(
                &mut tx,
                source.permission_mode.as_deref(),
                source.interaction_mode.as_deref(),
                &new_session_id,
                0,
                upto,
            )
            .await?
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
        let transcript_seq =
            max_content_seq_upto_in_conn(&mut tx, &new_session_id, 0, upto).await?;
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
    /// which inherits the old epoch's prefix up to `to_seq` through a
    /// zero-copy `session_epoch_cuts` pointer (no rows copied; reads re-key
    /// inherited event ids for the new epoch), and the live log goes on from
    /// `last_seq = to_seq`. The session's state projection is rebuilt from
    /// those logical events, so what a snapshot shows agrees with the log.
    ///
    /// `to_seq` must satisfy `0 <= to_seq <= last_seq` (current epoch), else
    /// `StoreError::InvalidEvent`. Nothing is deleted: the old epoch's rows
    /// stay for audit and `list_events` only reads the logical current one.
    /// What the session keeps of its projected messages is the caller's to
    /// cut. No hub event is appended here; callers broadcast
    /// `hub.snapshot-required`.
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
        // Zero-copy lineage: the new epoch inherits the old epoch's prefix up
        // to `to_seq`; no events are copied. Record the cut first so projection
        // folding reads the new logical epoch exactly as later reads will.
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
        let last_event_at = if to_seq > 0 {
            timestamp_upto_in_conn(&mut tx, session_id, session.epoch, to_seq).await?
        } else {
            None
        };
        let projection = if to_seq > 0
            && to_seq == session.last_seq
            && let Some(mut cloned) =
                crate::session_state::load_projection_snapshot_in_tx(&mut tx, session_id).await?
        {
            let mode = cloned.mode.get_or_insert_default();
            mode.permission_mode = session.permission_mode.clone();
            mode.interaction_mode = session.interaction_mode.clone();
            cloned
        } else {
            fold_projection_in_conn(
                &mut tx,
                session.permission_mode.as_deref(),
                session.interaction_mode.as_deref(),
                session_id,
                new_epoch,
                to_seq,
            )
            .await?
        };

        let transcript_seq =
            max_content_seq_upto_in_conn(&mut tx, session_id, new_epoch, to_seq).await?;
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
        crate::checkpoints::delete_session_checkpoint_in_tx(&mut tx, session_id).await?;
        crate::session_state::save_projection_in_tx(&mut tx, session_id, &projection, now).await?;
        crate::session_state::replace_tool_records_in_tx(&mut tx, session_id, &projection.tools)
            .await?;
        tx.commit().await?;

        session.epoch = new_epoch;
        session.last_seq = to_seq;
        session.transcript_seq = transcript_seq;
        if let Some(last_event_at) = last_event_at {
            session.last_event_at = Some(last_event_at);
        }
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
        let mut conn = self.read_pool.acquire().await?;
        timestamp_upto_in_conn(&mut conn, session_id, epoch, to_seq).await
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
