//! Message projection table helpers (REST timeline reads) and the
//! full-text search index kept in sync with the `messages` projection.

use std::collections::HashSet;

use serde_json::Value;
use sqlx::mysql::{MySql, MySqlRow};
use sqlx::{Row, Transaction};

use crate::models::{MessageDeleteOutcome, MessageRow, MessageStateRow, NewMessage};
use crate::store::now_ms;
use crate::{Result, Store};

fn row_to_message(row: &MySqlRow) -> Result<MessageRow> {
    let content_raw: String = row.try_get("content")?;
    let content: Value = serde_json::from_str(&content_raw)?;
    Ok(MessageRow {
        id: row.try_get("id")?,
        session_id: row.try_get("session_id")?,
        seq: row.try_get("seq")?,
        local_id: row.try_get("local_id")?,
        role: row.try_get("role")?,
        content,
        created_at: row.try_get("created_at")?,
        invoked_at: row.try_get("invoked_at")?,
        delivery_state: row.try_get("delivery_state")?,
        event_seq: row.try_get("event_seq")?,
    })
}

const MESSAGE_COLUMNS: &str = "id, session_id, seq, local_id, role, content, created_at, \
     invoked_at, delivery_state, event_seq";

/// Recursively collect searchable text from a `messages.content` JSON value.
///
/// Supported shapes:
/// - a bare JSON string (`"hello"`);
/// - a text block object (`{"type":"text","text":"..."}`);
/// - an array of blocks (`[{"type":"text","text":"..."}, ...]`);
/// - nested containers holding `text` fields (e.g. `{"content": [...]}`, so
///   any nested object/array is walked too).
///
/// Only `text` string values are indexed — JSON keys, `type`/`id` tags and
/// unrelated scalars are deliberately skipped, and nothing is escaped: the
/// stored index text is plain UTF-8 ready for snippet highlighting.
fn collect_text(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                out.push(trimmed.to_string());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_text(item, out);
            }
        }
        Value::Object(map) => {
            if let Some(Value::String(text)) = map.get("text") {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    out.push(trimmed.to_string());
                }
            }
            for (key, child) in map {
                if key == "text" {
                    continue;
                }
                if child.is_array() || child.is_object() {
                    collect_text(child, out);
                }
            }
        }
        _ => {}
    }
}

/// Extract the plain text indexed in `message_search` from a message's
/// `content` JSON. Returns an empty string when the content carries no text.
pub fn extract_searchable_text(content: &Value) -> String {
    let mut parts = Vec::new();
    collect_text(content, &mut parts);
    parts.join("\n").trim().to_string()
}

/// Upsert (or clear) one `message_search` row inside `tx`. Empty text removes
/// the row so stale content never stays searchable.
pub(crate) async fn write_search_row(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    message_id: &str,
    seq: i64,
    text: &str,
) -> Result<()> {
    if text.trim().is_empty() {
        sqlx::query("DELETE FROM message_search WHERE session_id = ? AND message_id = ?")
            .bind(session_id)
            .bind(message_id)
            .execute(&mut **tx)
            .await?;
    } else {
        sqlx::query(
            "INSERT INTO message_search (session_id, message_id, seq, text) VALUES (?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE seq = VALUES(seq), text = VALUES(text)",
        )
        .bind(session_id)
        .bind(message_id)
        .bind(seq)
        .bind(text)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// Record a user message's time on its session (`last_user_message_at`, the
/// old hub's `lastUserMessageAt`): the list's ordering clock. Only a
/// user-role row moves it, and only forward — deletion, rewind and agent
/// output never change it.
pub(crate) async fn note_user_message_in_tx(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
    role: Option<&str>,
    created_at: i64,
) -> Result<()> {
    if role != Some("user") {
        return Ok(());
    }
    sqlx::query(
        "UPDATE sessions SET last_user_message_at = ? \
         WHERE id = ? AND (last_user_message_at IS NULL OR last_user_message_at < ?)",
    )
    .bind(created_at)
    .bind(session_id)
    .bind(created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Lock the owning `sessions` row for the rest of `tx`.
///
/// Per-session projected-message `seq` allocation takes this row lock first,
/// then reads the session's current `MAX(seq)` and inserts `MAX(seq) + 1`.
/// Serializing on the session row (instead of relying on `MAX(seq)`
/// gap-locking, which is fragile on an empty table / index end) guarantees
/// concurrent writers for the same session never receive the same `seq`.
async fn lock_session_for_messages(
    tx: &mut Transaction<'_, MySql>,
    session_id: &str,
) -> Result<()> {
    let row = sqlx::query("SELECT id FROM sessions WHERE id = ? FOR UPDATE")
        .bind(session_id)
        .fetch_optional(&mut **tx)
        .await?;
    if row.is_none() {
        return Err(crate::StoreError::SessionNotFound(session_id.to_string()));
    }
    Ok(())
}

/// Read `COALESCE(MAX(seq), 0) + 1` for one session inside `tx` (caller holds
/// [`lock_session_for_messages`]). The `FOR UPDATE` read keeps the lookup a
/// current read, so it always sees rows committed by the previous lock owner.
async fn next_message_seq_in_tx(tx: &mut Transaction<'_, MySql>, session_id: &str) -> Result<i64> {
    let max: Option<i64> = sqlx::query_scalar(
        "SELECT seq FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT 1 FOR UPDATE",
    )
    .bind(session_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(max.unwrap_or(0) + 1)
}

/// The id an answer keeps when a later answer takes its own: the id it had,
/// then `~` and the moment it settled — never longer than `messages.id`
/// holds. No live row is keyed by it: the client core gives its live rows
/// the plain item id.
fn kept_answer_id(id: &str, settled_at: i64) -> String {
    const MAX_ID_CHARS: usize = 64;
    let suffix = format!("~{settled_at}");
    if id.chars().count() + suffix.chars().count() <= MAX_ID_CHARS {
        return format!("{id}{suffix}");
    }
    let keep = MAX_ID_CHARS - suffix.chars().count();
    format!("{}{}", id.chars().take(keep).collect::<String>(), suffix)
}

/// Delete message rows a caller selected under lock: each with its search
/// row and its queued prompt, leaving a tombstone. Answers the ids deleted.
async fn delete_message_rows(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    session_id: &str,
    rows: &[sqlx::mysql::MySqlRow],
) -> Result<Vec<String>> {
    let now = crate::store::now_ms();
    let mut deleted_ids = Vec::with_capacity(rows.len());
    for row in rows {
        let id: String = row.try_get("id")?;
        let seq: i64 = row.try_get("seq")?;
        let local_id: Option<String> = row.try_get("local_id")?;
        sqlx::query("DELETE FROM message_search WHERE session_id = ? AND message_id = ?")
            .bind(session_id)
            .bind(&id)
            .execute(&mut **tx)
            .await?;
        sqlx::query("DELETE FROM messages WHERE session_id = ? AND id = ?")
            .bind(session_id)
            .bind(&id)
            .execute(&mut **tx)
            .await?;
        sqlx::query(
            "INSERT INTO deleted_messages (session_id, message_id, seq, deleted_at) \
             VALUES (?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE seq = VALUES(seq), deleted_at = VALUES(deleted_at)",
        )
        .bind(session_id)
        .bind(&id)
        .bind(seq)
        .bind(now)
        .execute(&mut **tx)
        .await?;
        if let Some(local_id) = local_id.as_deref().filter(|s| !s.trim().is_empty()) {
            sqlx::query(
                "DELETE FROM session_prompt_queue WHERE session_id = ? AND client_message_id = ?",
            )
            .bind(session_id)
            .bind(local_id)
            .execute(&mut **tx)
            .await?;
        }
        deleted_ids.push(id);
    }
    Ok(deleted_ids)
}

impl Store {
    /// Upsert a projected message by id with an explicit `seq`. The full-text
    /// search index (`message_search`) is updated in the same transaction so
    /// indexed text always mirrors the stored content.
    ///
    /// This is the legacy/importer/fork path: callers supply the row's `seq`
    /// (imported history keeps its original, possibly interleaved, legacy seq).
    /// New live projections should use [`Store::insert_message_next_seq`].
    pub async fn insert_message(&self, new: NewMessage) -> Result<()> {
        self.insert_message_with_delivery(new, None, None).await
    }

    /// [`Self::insert_message`] carrying what the old hub kept of the row's
    /// delivery: when the agent took the message, and the old hub's own word
    /// for how far it got (`queued`, `invoked`, `lost`…), kept as it was. On a
    /// row that exists both are brought up to date; `None` leaves a column as
    /// it is. A message the old hub shows as taken must never come across as
    /// still waiting for the agent.
    pub async fn insert_message_with_delivery(
        &self,
        new: NewMessage,
        invoked_at: Option<i64>,
        delivery_state: Option<&str>,
    ) -> Result<()> {
        let content_json = serde_json::to_string(&new.content)?;
        let search_text = extract_searchable_text(&new.content);
        let delivery_state = delivery_state.map(str::trim).filter(|s| !s.is_empty());
        let mut tx = self.pool.begin().await?;
        // A new row starts as `queued` (the column's own default); on a row
        // that exists `None` leaves the fact as it is. And a source that has
        // nothing of when the agent took a row this hub already knows was
        // taken does not put its plainer word for it over this hub's.
        let inserted_state = delivery_state.unwrap_or("queued");
        sqlx::query(
            "INSERT INTO messages (id, session_id, seq, local_id, role, content, created_at, \
                                 invoked_at, delivery_state) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE content = VALUES(content), seq = VALUES(seq), \
               local_id = VALUES(local_id), role = VALUES(role), created_at = VALUES(created_at), \
               delivery_state = IF(? IS NULL AND invoked_at IS NOT NULL, delivery_state, \
                                   COALESCE(?, delivery_state)), \
               invoked_at = COALESCE(?, invoked_at)",
        )
        .bind(&new.id)
        .bind(&new.session_id)
        .bind(new.seq)
        .bind(&new.local_id)
        .bind(&new.role)
        .bind(&content_json)
        .bind(new.created_at)
        .bind(invoked_at)
        .bind(inserted_state)
        .bind(invoked_at)
        .bind(delivery_state)
        .bind(invoked_at)
        .execute(&mut *tx)
        .await?;
        write_search_row(&mut tx, &new.session_id, &new.id, new.seq, &search_text).await?;
        note_user_message_in_tx(
            &mut tx,
            &new.session_id,
            new.role.as_deref(),
            new.created_at,
        )
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Note when the agent took a prompt: written once on the row, never
    /// moved. `true` when the row was there to note it on.
    pub async fn mark_message_invoked(
        &self,
        session_id: &str,
        message_id: &str,
        invoked_at: i64,
    ) -> Result<bool> {
        let res = sqlx::query(
            "UPDATE messages SET invoked_at = ? WHERE session_id = ? AND id = ? AND invoked_at IS NULL",
        )
        .bind(invoked_at)
        .bind(session_id)
        .bind(message_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected() > 0)
    }

    /// Put a message row at the journal seq of the event it belongs to
    /// (migration 0024). Called when an answer settles (its `message.settled`
    /// seq), when a prompt is enqueued (`prompt.queued`), and when the runner
    /// takes it (`turn.started` seq, which also moves a prompt dispatched
    /// from the queue forward, as `resequence_queued_prompt` does its
    /// position).
    pub async fn set_message_event_seq(
        &self,
        session_id: &str,
        message_id: &str,
        event_seq: i64,
    ) -> Result<()> {
        sqlx::query("UPDATE messages SET event_seq = ? WHERE session_id = ? AND id = ?")
            .bind(event_seq)
            .bind(session_id)
            .bind(message_id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Message rows whose journal seq lies in an open interval (`after` and
    /// `before` exclusive), in `seq` order (newest first when `newest_first`).
    /// Rows with `event_seq IS NULL` are not part of this read.
    pub async fn list_messages_by_event_seq(
        &self,
        session_id: &str,
        after_excl: Option<i64>,
        before_excl: Option<i64>,
        newest_first: bool,
        limit: i64,
    ) -> Result<Vec<MessageRow>> {
        let mut sql = format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages \
             WHERE session_id = ? AND event_seq IS NOT NULL"
        );
        if after_excl.is_some() {
            sql.push_str(" AND event_seq > ?");
        }
        if before_excl.is_some() {
            sql.push_str(" AND event_seq < ?");
        }
        sql.push_str(if newest_first {
            " ORDER BY event_seq DESC, created_at DESC, id ASC LIMIT ?"
        } else {
            " ORDER BY event_seq ASC, created_at ASC, id ASC LIMIT ?"
        });
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(session_id);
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
            out.push(row_to_message(row)?);
        }
        Ok(out)
    }

    /// The session's message rows not yet tied to a journal event (rows
    /// projected before migration 0024, or by the previous build after a
    /// rollback). The timeline places them by the latest event at or before
    /// their timestamp.
    pub async fn list_messages_without_event_seq(
        &self,
        session_id: &str,
    ) -> Result<Vec<MessageRow>> {
        let sql = format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages \
             WHERE session_id = ? AND event_seq IS NULL ORDER BY created_at ASC, id ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_all(&self.read_pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_message(row)?);
        }
        Ok(out)
    }

    /// `(timestamp, seq)` of the session's timeline-row events in `epoch`
    /// (tools, thinking/message settled, turn boundaries, prompt queue
    /// events) sorted by time then seq: where an unmapped message row sits
    /// on the timeline is the latest of these at or before its timestamp.
    /// Streaming deltas are left out — they produce no row and would swamp
    /// a long session's log.
    pub async fn visible_event_positions(
        &self,
        session_id: &str,
        epoch: i64,
    ) -> Result<Vec<(i64, i64)>> {
        let rows = sqlx::query(
            "SELECT `timestamp`, seq FROM session_events \
             WHERE session_id = ? AND epoch = ? AND event_type IN ( \
               'turn.started', 'turn.ended', 'message.settled', \
               'thinking.settled', 'tool.started', 'tool.updated', \
               'tool.output', 'tool.diff', 'tool.completed', 'tool.failed', \
               'tool.cancelled', 'prompt.queued', 'prompt.consumed', \
               'prompt.steered', 'prompt.cancelled', 'prompt.requeued') \
             ORDER BY `timestamp` ASC, seq ASC LIMIT 200000",
        )
        .bind(session_id)
        .bind(epoch)
        .fetch_all(&self.read_pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let ts: i64 = row.try_get("timestamp")?;
            let seq: i64 = row.try_get("seq")?;
            out.push((ts, seq));
        }
        Ok(out)
    }

    /// The newest message row's timeline position (`(created_at, event_seq)`)
    /// in the session's current epoch, if any message is tied to an event.
    pub async fn newest_message_position(&self, session_id: &str) -> Result<Option<(i64, i64)>> {
        let row = sqlx::query(
            "SELECT created_at, event_seq FROM messages \
             WHERE session_id = ? AND event_seq IS NOT NULL \
             ORDER BY event_seq DESC LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.read_pool)
        .await?;
        Ok(match row {
            Some(row) => {
                let at: i64 = row.try_get("created_at")?;
                let seq: i64 = row.try_get("event_seq")?;
                Some((at, seq))
            }
            None => None,
        })
    }

    /// Insert or update one projected message, assigning the session's next
    /// monotonic `seq` (`COALESCE(MAX(seq), 0) + 1`) inside a transaction that
    /// locks the owner `sessions` row (`SELECT ... FOR UPDATE`).
    ///
    /// - `new.seq` is ignored; the assigned (or retained, see below) `seq` is
    ///   returned.
    /// - A new message receives `MAX(seq) + 1`, so live projections follow
    ///   insertion order and legacy rows imported with explicit (interleaved)
    ///   seq values keep their original positions — the first new message
    ///   lands at `legacy_max + 1`.
    /// - Re-projecting an existing `(session_id, id)` (idempotent retry /
    ///   re-settle) updates the row in place and keeps its **original** `seq`,
    ///   so a retried prompt or re-settled assistant item never jumps later in
    ///   the timeline.
    /// - `message_search` stays in sync in the same transaction.
    ///
    /// Concurrent writers for one session are serialized by the session row
    /// lock, so they never collide on `seq`. Different sessions are independent.
    /// Put messages into a session at once, in the order given, after the
    /// ones it has — as the turns of a session an agent kept on a machine are
    /// taken into a session of the hub's own. `seq` is assigned here (the
    /// `seq` of each `NewMessage` is ignored); a row and its search row are
    /// written for each, or nothing when any of it fails. Answers how many.
    pub async fn insert_messages_in_order(
        &self,
        session_id: &str,
        messages: Vec<NewMessage>,
    ) -> Result<i64> {
        if messages.is_empty() {
            return Ok(0);
        }
        let count = messages.len() as i64;
        let mut tx = self.pool.begin().await?;
        lock_session_for_messages(&mut tx, session_id).await?;
        let mut seq = next_message_seq_in_tx(&mut tx, session_id).await?;
        for message in messages {
            let content_json = serde_json::to_string(&message.content)?;
            let search_text = extract_searchable_text(&message.content);
            sqlx::query(
                "INSERT INTO messages (id, session_id, seq, local_id, role, content, created_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&message.id)
            .bind(session_id)
            .bind(seq)
            .bind(&message.local_id)
            .bind(&message.role)
            .bind(&content_json)
            .bind(message.created_at)
            .execute(&mut *tx)
            .await?;
            write_search_row(&mut tx, session_id, &message.id, seq, &search_text).await?;
            note_user_message_in_tx(
                &mut tx,
                session_id,
                message.role.as_deref(),
                message.created_at,
            )
            .await?;
            seq += 1;
        }
        tx.commit().await?;
        Ok(count)
    }

    /// Project one live message row under its own id with the session's next
    /// `seq`; a row of that id that is already there is brought up to date.
    ///
    /// One answer is never written over another. A runner makes the id of a
    /// turn's answer from the turn's number, and a restarted runner numbers
    /// the session's turns again from 1: the second life's `msg-turn_1` is
    /// the id of an answer long settled, and updating that row in place
    /// replaced the old answer with the new one — the conversation lost a
    /// reply every time the runner restarted between two turns. So an
    /// assistant row whose text differs under an id that is taken keeps the
    /// answer already there, under an id of its own (`<id>~<when it
    /// settled>`, what no live row is keyed by), and the new answer takes the
    /// plain id — the one the client core gives its live row, which a
    /// reconcile then finds as the same message. The same answer again
    /// (an event redelivered) only refreshes its row.
    pub async fn insert_message_next_seq(&self, new: NewMessage) -> Result<i64> {
        let content_json = serde_json::to_string(&new.content)?;
        let search_text = extract_searchable_text(&new.content);
        let mut tx = self.pool.begin().await?;
        lock_session_for_messages(&mut tx, &new.session_id).await?;
        let existing = sqlx::query(
            "SELECT seq, content, created_at FROM messages WHERE session_id = ? AND id = ? FOR UPDATE",
        )
        .bind(&new.session_id)
        .bind(&new.id)
        .fetch_optional(&mut *tx)
        .await?;
        let is_answer = new.role.as_deref() == Some("assistant");
        let mut insert_fresh = false;
        let seq = match existing {
            Some(row) => {
                let seq: i64 = row.try_get("seq")?;
                let held_content: String = row.try_get("content")?;
                let held_at: i64 = row.try_get("created_at")?;
                if is_answer && held_content != content_json {
                    // The answer that was there stays, under an id of its own.
                    let kept_id = kept_answer_id(&new.id, held_at);
                    sqlx::query("UPDATE messages SET id = ? WHERE session_id = ? AND id = ?")
                        .bind(&kept_id)
                        .bind(&new.session_id)
                        .bind(&new.id)
                        .execute(&mut *tx)
                        .await?;
                    sqlx::query(
                        "UPDATE message_search SET message_id = ? WHERE session_id = ? AND message_id = ?",
                    )
                    .bind(&kept_id)
                    .bind(&new.session_id)
                    .bind(&new.id)
                    .execute(&mut *tx)
                    .await?;
                    insert_fresh = true;
                    seq
                } else {
                    sqlx::query(
                        "UPDATE messages SET local_id = ?, role = ?, content = ?, created_at = ? \
                         WHERE session_id = ? AND id = ?",
                    )
                    .bind(&new.local_id)
                    .bind(&new.role)
                    .bind(&content_json)
                    .bind(new.created_at)
                    .bind(&new.session_id)
                    .bind(&new.id)
                    .execute(&mut *tx)
                    .await?;
                    seq
                }
            }
            None => {
                insert_fresh = true;
                0
            }
        };
        let seq = if insert_fresh {
            let seq = next_message_seq_in_tx(&mut tx, &new.session_id).await?;
            sqlx::query(
                "INSERT INTO messages (id, session_id, seq, local_id, role, content, created_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&new.id)
            .bind(&new.session_id)
            .bind(seq)
            .bind(&new.local_id)
            .bind(&new.role)
            .bind(&content_json)
            .bind(new.created_at)
            .execute(&mut *tx)
            .await?;
            seq
        } else {
            seq
        };
        write_search_row(&mut tx, &new.session_id, &new.id, seq, &search_text).await?;
        note_user_message_in_tx(
            &mut tx,
            &new.session_id,
            new.role.as_deref(),
            new.created_at,
        )
        .await?;
        tx.commit().await?;
        Ok(seq)
    }

    /// Hard-delete one projected message row and its `message_search` row
    /// without writing a `deleted_messages` tombstone or applying the
    /// [`Store::delete_message`] closure. Used to roll back a projection that
    /// was written just before a runner command send failed.
    pub async fn remove_projected_message(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<bool> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM message_search WHERE session_id = ? AND message_id = ?")
            .bind(session_id)
            .bind(message_id)
            .execute(&mut *tx)
            .await?;
        let deleted = sqlx::query("DELETE FROM messages WHERE session_id = ? AND id = ?")
            .bind(session_id)
            .bind(message_id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(deleted.rows_affected() > 0)
    }

    /// Position a queued prompt's projected user message at the boundary
    /// between the already-ordered timeline and the prompts still waiting in
    /// `session_prompt_queue`.
    ///
    /// Called when a queued prompt is dispatched (and when a failed dispatch
    /// is rolled back): rows that are **not** still in the durable queue keep
    /// their relative order; `message_id` is placed directly after them
    /// (`MAX(non-queued seq) + 1`); the remaining queued prompts follow in
    /// ascending `seq` order (FIFO), bumping any `seq` that would not increase.
    /// `message_search.seq` is updated in the same transaction.
    ///
    /// Why: a prompt queued while a turn is active is projected at enqueue time
    /// (`delivery_state = "queued"`), so its first `seq` predates the assistant
    /// `message.settled` projected for the running turn (which takes
    /// `MAX(seq) + 1`). Re-sequencing at dispatch time moves the dispatched
    /// prompt after that settlement — and keeps the other queued prompts behind
    /// it — so reloading history shows the turns in conversational order.
    ///
    /// Returns `Ok(Some(new_seq))` for the positioned row, `Ok(None)` when the
    /// message row does not exist (projection failed at enqueue time), or an
    /// error when the session is missing / the transaction fails.
    pub async fn resequence_queued_prompt(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<Option<i64>> {
        let mut tx = self.pool.begin().await?;
        lock_session_for_messages(&mut tx, session_id).await?;
        let rows = sqlx::query(
            "SELECT id, seq, created_at FROM messages WHERE session_id = ? ORDER BY seq ASC, id ASC FOR UPDATE",
        )
        .bind(session_id)
        .fetch_all(&mut *tx)
        .await?;
        let queue_rows =
            sqlx::query("SELECT client_message_id FROM session_prompt_queue WHERE session_id = ?")
                .bind(session_id)
                .fetch_all(&mut *tx)
                .await?;
        let queued_ids: HashSet<String> = queue_rows
            .iter()
            .filter_map(|row| row.try_get::<String, _>("client_message_id").ok())
            .collect();

        let mut ordered: Vec<(String, i64, i64)> = Vec::with_capacity(rows.len());
        for row in &rows {
            ordered.push((
                row.try_get("id")?,
                row.try_get("seq")?,
                row.try_get("created_at")?,
            ));
        }
        let Some((target_seq, target_created_at)) = ordered
            .iter()
            .find(|(id, _, _)| id == message_id)
            .map(|(_, seq, created_at)| (*seq, *created_at))
        else {
            return Ok(None);
        };
        let target_is_queued = queued_ids.contains(message_id);

        // Everything not still in the durable queue keeps its relative order;
        // the target is treated as the head of the queue block (even if the
        // caller has not deleted its queue row yet).
        let mut max_fixed: i64 = 0;
        let mut max_fixed_at: i64 = 0;
        let mut queued: Vec<(String, i64, i64)> = Vec::new();
        for (id, seq, created_at) in &ordered {
            if id == message_id {
                continue;
            }
            if queued_ids.contains(id) {
                queued.push((id.clone(), *seq, *created_at));
            } else {
                max_fixed = max_fixed.max(*seq);
                max_fixed_at = max_fixed_at.max(*created_at);
            }
        }
        let queued_increasing = queued.windows(2).all(|w| w[0].1 < w[1].1);
        let already_placed = target_seq > max_fixed
            && queued.iter().all(|(_, seq, _)| *seq > target_seq)
            && queued_increasing;
        if already_placed && (target_is_queued || target_created_at >= max_fixed_at) {
            return Ok(Some(target_seq));
        }

        // Position ordering uses `(created_at, seq)`. A queued prompt was
        // projected at enqueue time; when it is dispatched (or realigned
        // after the queue changed) it must move to the boundary after every
        // already-settled row, and its remaining queue rows must follow it in
        // position order too — bumping `seq` alone left the old `created_at`
        // behind and an after-cursor that had passed the old position never
        // saw the dispatch again.
        let new_at = now_ms().max(max_fixed_at).max(target_created_at);
        let mut new_seq = target_seq;
        if !already_placed {
            let mut updates: Vec<(String, i64)> = Vec::new();
            new_seq = max_fixed + 1;
            let mut prev = new_seq;
            updates.push((message_id.to_string(), new_seq));
            for (id, seq, _) in &queued {
                let placed = if *seq > prev { *seq } else { prev + 1 };
                prev = placed;
                if placed != *seq {
                    updates.push((id.clone(), placed));
                }
            }
            for (id, seq) in &updates {
                sqlx::query("UPDATE messages SET seq = ? WHERE session_id = ? AND id = ?")
                    .bind(seq)
                    .bind(session_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                sqlx::query(
                    "UPDATE message_search SET seq = ? WHERE session_id = ? AND message_id = ?",
                )
                .bind(seq)
                .bind(session_id)
                .bind(id)
                .execute(&mut *tx)
                .await?;
            }
        }
        if target_created_at != new_at {
            sqlx::query("UPDATE messages SET created_at = ? WHERE session_id = ? AND id = ?")
                .bind(new_at)
                .bind(session_id)
                .bind(message_id)
                .execute(&mut *tx)
                .await?;
        }
        if !target_is_queued || !already_placed {
            for (id, _, created_at) in &queued {
                if *created_at != new_at {
                    sqlx::query(
                        "UPDATE messages SET created_at = ? WHERE session_id = ? AND id = ?",
                    )
                    .bind(new_at)
                    .bind(session_id)
                    .bind(id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        }
        tx.commit().await?;
        Ok(Some(new_seq))
    }

    /// Fetch one projected message by `(session_id, id)`.
    pub async fn get_message(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<Option<MessageRow>> {
        let sql = format!("SELECT {MESSAGE_COLUMNS} FROM messages WHERE session_id = ? AND id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(message_id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_message(&row)?)),
            None => Ok(None),
        }
    }

    /// The row a client sent under `local_id` — its id or its local id —
    /// with its place in the transcript and when the agent took it.
    pub async fn find_message_by_local_id(
        &self,
        session_id: &str,
        local_id: &str,
    ) -> Result<Option<MessageRow>> {
        let sql = format!(
            "SELECT {MESSAGE_COLUMNS} FROM messages \
             WHERE session_id = ? AND (local_id = ? OR id = ?) ORDER BY seq ASC LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .bind(local_id)
            .bind(local_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_message).transpose()
    }

    /// Update one projected message's `delivery_state`
    /// (`queued` / `dispatched` / `cancelled` ...). Returns `true` when a row
    /// was updated, `false` when no `(session_id, id)` row exists.
    pub async fn set_message_delivery_state(
        &self,
        session_id: &str,
        message_id: &str,
        state: &str,
    ) -> Result<bool> {
        let res =
            sqlx::query("UPDATE messages SET delivery_state = ? WHERE session_id = ? AND id = ?")
                .bind(state)
                .bind(session_id)
                .bind(message_id)
                .execute(&self.pool)
                .await?;
        Ok(res.rows_affected() > 0)
    }

    /// What became of some of a session's prompt rows, keyed by the client
    /// message id they were sent under (the old hub's
    /// `getLocalMessageStates`): when the agent took each one and how far it
    /// got. An id with no row is simply not in the answer.
    pub async fn list_message_states(
        &self,
        session_id: &str,
        local_ids: &[String],
    ) -> Result<Vec<MessageStateRow>> {
        if local_ids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = vec!["?"; local_ids.len()].join(", ");
        let sql = format!(
            "SELECT id, local_id, created_at, invoked_at, delivery_state FROM messages \
             WHERE session_id = ? AND (id IN ({placeholders}) OR local_id IN ({placeholders}))"
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql)).bind(session_id);
        for id in local_ids {
            query = query.bind(id);
        }
        for id in local_ids {
            query = query.bind(id);
        }
        let rows = query.fetch_all(&self.pool).await?;
        rows.into_iter()
            .map(|row| {
                let id: Option<String> = row.try_get("id")?;
                let local_id: Option<String> = row.try_get("local_id")?;
                Ok(MessageStateRow {
                    local_id: local_id
                        .filter(|s| !s.is_empty())
                        .or(id)
                        .unwrap_or_default(),
                    created_at: row.try_get("created_at")?,
                    invoked_at: row.try_get("invoked_at")?,
                    delivery_state: row.try_get("delivery_state")?,
                })
            })
            .collect()
    }

    /// Say of every prompt that still reads `queued` but has no row in the
    /// durable queue that it is `lost`: this hub will never dispatch it. One
    /// comes that way from an import, or from a dispatch cut between removing
    /// its queue row and marking it. Only user prompts are looked at — an
    /// agent's own rows are never dispatched, and read `queued` for good.
    /// Returns how many rows were so marked.
    pub async fn mark_orphaned_queued_messages(&self) -> Result<u64> {
        let res = sqlx::query(
            "UPDATE messages m \
             SET m.delivery_state = 'lost' \
             WHERE m.role = 'user' AND m.invoked_at IS NULL AND m.delivery_state = 'queued' \
               AND NOT EXISTS (SELECT 1 FROM session_prompt_queue q \
                               WHERE q.session_id = m.session_id AND q.client_message_id = m.id)",
        )
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }

    /// The prompts of a session that still read `queued` with no row in the
    /// durable queue to dispatch them from, as `(id, local_id, created_at)` —
    /// what the sweep says `lost` of, and what an import looks at to tell a
    /// prompt the old hub pruned (after the agent took it) from one it still
    /// holds.
    pub async fn list_untaken_queued_prompts(
        &self,
        session_id: &str,
    ) -> Result<Vec<(String, Option<String>, i64)>> {
        let sql = "SELECT m.id, m.local_id, m.created_at FROM messages m \
                   WHERE m.session_id = ? AND m.role = 'user' \
                     AND m.invoked_at IS NULL AND m.delivery_state = 'queued' \
                     AND NOT EXISTS (SELECT 1 FROM session_prompt_queue q \
                                     WHERE q.session_id = m.session_id AND q.client_message_id = m.id) \
                   ORDER BY m.created_at ASC, m.id ASC";
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql.to_string()))
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?;
        rows.into_iter()
            .map(|row| {
                Ok((
                    row.try_get("id")?,
                    row.try_get("local_id")?,
                    row.try_get("created_at")?,
                ))
            })
            .collect()
    }

    /// The prompts of a session that were handed to a runner and never taken
    /// — `dispatched`, with no `invoked_at` — made before `before_created_at`
    /// and not before `after_created_at` (0: however old), oldest first, as
    /// `(id, local_id)`. What a runner that came back without them looks at
    /// to take them back.
    pub async fn list_untaken_dispatched_prompts(
        &self,
        session_id: &str,
        before_created_at: i64,
        after_created_at: i64,
    ) -> Result<Vec<(String, Option<String>)>> {
        let rows = sqlx::query(
            "SELECT m.id, m.local_id FROM messages m \
             WHERE m.session_id = ? AND m.role = 'user' AND m.invoked_at IS NULL \
               AND m.delivery_state IN ('dispatched', 'sent') AND m.created_at < ? AND m.created_at >= ? \
             ORDER BY m.created_at ASC, m.id ASC",
        )
        .bind(session_id)
        .bind(before_created_at)
        .bind(after_created_at)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| Ok((row.try_get("id")?, row.try_get("local_id")?)))
            .collect()
    }

    /// Whether an agent took the message already: the hub heard the
    /// `turn.started` of the turn that runs it (`invoked_at` is written then,
    /// and never moved). `false` when there is no such message.
    pub async fn message_invoked(&self, session_id: &str, message_id: &str) -> Result<bool> {
        let invoked: Option<Option<i64>> =
            sqlx::query_scalar("SELECT invoked_at FROM messages WHERE session_id = ? AND id = ?")
                .bind(session_id)
                .bind(message_id)
                .fetch_optional(&self.pool)
                .await?;
        Ok(invoked.flatten().is_some())
    }

    /// Prompts handed to a capability runner that never accepted them
    /// (`delivery_state = 'sent'`, `invoked_at IS NULL`) created at or after
    /// `since`, as `(id, local_id)`. A runner that advertises
    /// `capabilities.acceptedReceipt` leaves a prompt `sent` until its
    /// `accepted` receipt arrives; if its connection goes away first, the
    /// prompt never ran and goes back to the queue (K3-2).
    pub async fn list_sent_unaccepted_prompts(
        &self,
        session_id: &str,
        since: i64,
    ) -> Result<Vec<(String, Option<String>)>> {
        let rows = sqlx::query(
            "SELECT m.id, m.local_id FROM messages m \
             WHERE m.session_id = ? AND m.role = 'user' AND m.invoked_at IS NULL \
               AND m.delivery_state = 'sent' AND m.created_at >= ? \
             ORDER BY m.created_at ASC, m.id ASC",
        )
        .bind(session_id)
        .bind(since)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|row| Ok((row.try_get("id")?, row.try_get("local_id")?)))
            .collect()
    }

    /// [`Self::list_untaken_queued_prompts`] over every session not named in
    /// `session_ids`, as `(session_id, id, local_id, created_at)`. For the
    /// sessions a source no longer has at all, which it cannot speak for.
    pub async fn list_untaken_queued_prompts_outside(
        &self,
        session_ids: &[String],
    ) -> Result<Vec<(String, String, Option<String>, i64)>> {
        let mut sql = "SELECT m.session_id, m.id, m.local_id, m.created_at FROM messages m \
                       WHERE m.role = 'user' \
                         AND m.invoked_at IS NULL AND m.delivery_state = 'queued' \
                         AND NOT EXISTS (SELECT 1 FROM session_prompt_queue q \
                                         WHERE q.session_id = m.session_id AND q.client_message_id = m.id)"
            .to_string();
        if !session_ids.is_empty() {
            let placeholders = vec!["?"; session_ids.len()].join(", ");
            sql.push_str(&format!(" AND m.session_id NOT IN ({placeholders})"));
        }
        sql.push_str(" ORDER BY m.session_id ASC, m.created_at ASC, m.id ASC");
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        for id in session_ids {
            query = query.bind(id);
        }
        let rows = query.fetch_all(&self.pool).await?;
        rows.into_iter()
            .map(|row| {
                Ok((
                    row.try_get("session_id")?,
                    row.try_get("id")?,
                    row.try_get("local_id")?,
                    row.try_get("created_at")?,
                ))
            })
            .collect()
    }

    /// List projected messages for a session in ascending `seq` order.
    ///
    /// - `before_seq`: exclusive upper bound; returns the newest `limit` rows
    ///   below it (backward pagination).
    /// - `after_seq`: exclusive lower bound; when used alone returns the
    ///   earliest `limit` rows above it (forward catch-up).
    /// - both: returns the newest `limit` rows inside the open range
    ///   `(after_seq, before_seq)`.
    /// - neither: returns the newest `limit` rows (tail window).
    ///
    /// Rows are ordered by `(seq, id)` so duplicate legacy `seq` values order
    /// deterministically.
    pub async fn list_messages_window(
        &self,
        session_id: &str,
        limit: i64,
        before_seq: Option<i64>,
        after_seq: Option<i64>,
    ) -> Result<Vec<MessageRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("messages.window");
        let limit = limit.clamp(1, 500);
        let (rows, flip) = match (before_seq, after_seq) {
            (None, Some(after)) => {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE session_id = ? AND seq > ? ORDER BY seq ASC, id ASC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(after)
                    .bind(limit)
                    .fetch_all(&self.read_pool)
                    .await?;
                (rows, false)
            }
            (Some(before), None) => {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE session_id = ? AND seq < ? ORDER BY seq DESC, id DESC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(before)
                    .bind(limit)
                    .fetch_all(&self.read_pool)
                    .await?;
                (rows, true)
            }
            (Some(before), Some(after)) => {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE session_id = ? AND seq > ? AND seq < ? \
                     ORDER BY seq DESC, id DESC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(after)
                    .bind(before)
                    .bind(limit)
                    .fetch_all(&self.read_pool)
                    .await?;
                (rows, true)
            }
            (None, None) => {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE session_id = ? ORDER BY seq DESC, id DESC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(limit)
                    .fetch_all(&self.read_pool)
                    .await?;
                (rows, true)
            }
        };
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_message(row)?);
        }
        if flip {
            out.reverse();
        }
        Ok(out)
    }

    /// List projected messages ordered by the legacy timeline position
    /// `(created_at, seq)` — the order the old Web's message window uses.
    ///
    /// - `before`: exclusive upper bound position; returns the newest `limit`
    ///   rows below it, ascending by position.
    /// - `after`: exclusive lower bound position; returns the earliest `limit`
    ///   rows above it, ascending by position (bounded above by `until`, an
    ///   inclusive upper bound, when given).
    /// - neither: returns the newest `limit` rows, ascending by position.
    ///
    /// `before` takes precedence when both bounds are given.
    pub async fn list_messages_by_position(
        &self,
        session_id: &str,
        limit: i64,
        before: Option<(i64, i64)>,
        after: Option<(i64, i64)>,
        until: Option<(i64, i64)>,
    ) -> Result<Vec<MessageRow>> {
        let _sql_timer = crate::sql_metrics::QueryTimer::start("messages.by_position");
        let limit = limit.clamp(1, 500);
        let (rows, flip) = match (before, after) {
            (Some((at, seq)), _) => {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE session_id = ? AND (created_at < ? OR (created_at = ? AND seq < ?)) \
                     ORDER BY created_at DESC, seq DESC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(at)
                    .bind(at)
                    .bind(seq)
                    .bind(limit)
                    .fetch_all(&self.read_pool)
                    .await?;
                (rows, true)
            }
            (None, Some((at, seq))) => {
                let sql = match until {
                    Some(_) => format!(
                        "SELECT {MESSAGE_COLUMNS} FROM messages \
                         WHERE session_id = ? \
                           AND (created_at > ? OR (created_at = ? AND seq > ?)) \
                           AND (created_at < ? OR (created_at = ? AND seq <= ?)) \
                         ORDER BY created_at ASC, seq ASC LIMIT ?"
                    ),
                    None => format!(
                        "SELECT {MESSAGE_COLUMNS} FROM messages \
                         WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND seq > ?)) \
                         ORDER BY created_at ASC, seq ASC LIMIT ?"
                    ),
                };
                let query = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(at)
                    .bind(at)
                    .bind(seq);
                let query = match until {
                    Some((until_at, until_seq)) => {
                        query.bind(until_at).bind(until_at).bind(until_seq)
                    }
                    None => query,
                };
                let rows = query.bind(limit).fetch_all(&self.read_pool).await?;
                (rows, false)
            }
            (None, None) => {
                let sql = format!(
                    "SELECT {MESSAGE_COLUMNS} FROM messages \
                     WHERE session_id = ? ORDER BY created_at DESC, seq DESC LIMIT ?"
                );
                let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(session_id)
                    .bind(limit)
                    .fetch_all(&self.read_pool)
                    .await?;
                (rows, true)
            }
        };
        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            out.push(row_to_message(row)?);
        }
        if flip {
            out.reverse();
        }
        Ok(out)
    }

    /// The newest timeline position `(created_at, seq)` of a session's
    /// projected messages, or `None` when the session has none.
    pub async fn message_head_position(&self, session_id: &str) -> Result<Option<(i64, i64)>> {
        let row: Option<(i64, i64)> = sqlx::query_as(
            "SELECT created_at, seq FROM messages WHERE session_id = ? \
             ORDER BY created_at DESC, seq DESC LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    /// List messages for a session in ascending seq order (tail window).
    pub async fn list_messages(
        &self,
        session_id: &str,
        limit: i64,
        before_seq: Option<i64>,
    ) -> Result<Vec<MessageRow>> {
        self.list_messages_window(session_id, limit, before_seq, None)
            .await
    }

    /// List up to `limit` messages with `seq > after_seq`, ascending
    /// (earliest first) — forward catch-up from a known cursor.
    pub async fn list_messages_after(
        &self,
        session_id: &str,
        limit: i64,
        after_seq: i64,
    ) -> Result<Vec<MessageRow>> {
        self.list_messages_window(session_id, limit, None, Some(after_seq))
            .await
    }
}

impl Store {
    /// Delete one projected message plus its closure (B-04).
    ///
    /// The closure over the `messages` projection is:
    /// - the target row itself;
    /// - projection duplicates sharing the same `seq`;
    /// - rows sharing the same non-empty `local_id` (client message id).
    ///
    /// Associated `message_search` rows are removed and tombstones are written
    /// to `deleted_messages` in the same transaction. If the target carries a
    /// `local_id` and a queued prompt with that client message id is still in
    /// `session_prompt_queue`, that queued prompt row is removed too.
    ///
    /// The immutable event log (`session_events`) is **not** rewritten: no
    /// `message.deleted` event variant exists in protocol v1, so event replay
    /// / live events remain untouched (documented in `protocol-v1.md`).
    /// Returns `StoreError::MessageNotFound` when the target is absent.
    pub async fn delete_message(
        &self,
        session_id: &str,
        message_id: &str,
    ) -> Result<MessageDeleteOutcome> {
        let mut tx = self.pool.begin().await?;
        let target = sqlx::query(
            "SELECT id, seq, local_id FROM messages WHERE session_id = ? AND id = ? FOR UPDATE",
        )
        .bind(session_id)
        .bind(message_id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(target) = target else {
            return Err(crate::StoreError::MessageNotFound(message_id.to_string()));
        };
        let target_seq: i64 = target.try_get("seq")?;
        let target_local_id: Option<String> = target.try_get("local_id")?;

        let rows = match target_local_id.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(local_id) => {
                sqlx::query(
                    "SELECT id, seq, local_id FROM messages \
                     WHERE session_id = ? AND (seq = ? OR local_id = ?) \
                     ORDER BY seq ASC, id ASC",
                )
                .bind(session_id)
                .bind(target_seq)
                .bind(local_id)
                .fetch_all(&mut *tx)
                .await?
            }
            None => {
                sqlx::query(
                    "SELECT id, seq, local_id FROM messages \
                     WHERE session_id = ? AND seq = ? ORDER BY seq ASC, id ASC",
                )
                .bind(session_id)
                .bind(target_seq)
                .fetch_all(&mut *tx)
                .await?
            }
        };
        let now = crate::store::now_ms();
        let mut deleted_ids = Vec::with_capacity(rows.len());
        for row in &rows {
            let id: String = row.try_get("id")?;
            let seq: i64 = row.try_get("seq")?;
            let local_id: Option<String> = row.try_get("local_id")?;
            sqlx::query("DELETE FROM message_search WHERE session_id = ? AND message_id = ?")
                .bind(session_id)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM messages WHERE session_id = ? AND id = ?")
                .bind(session_id)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                "INSERT INTO deleted_messages (session_id, message_id, seq, deleted_at) \
                 VALUES (?, ?, ?, ?) \
                 ON DUPLICATE KEY UPDATE seq = VALUES(seq), deleted_at = VALUES(deleted_at)",
            )
            .bind(session_id)
            .bind(&id)
            .bind(seq)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            if let Some(local_id) = local_id.as_deref().filter(|s| !s.trim().is_empty()) {
                sqlx::query(
                    "DELETE FROM session_prompt_queue WHERE session_id = ? AND client_message_id = ?",
                )
                .bind(session_id)
                .bind(local_id)
                .execute(&mut *tx)
                .await?;
            }
            deleted_ids.push(id);
        }
        tx.commit().await?;
        let deleted_count = deleted_ids.len() as u64;
        Ok(MessageDeleteOutcome {
            deleted_message_ids: deleted_ids,
            deleted_count,
            expanded_reason: (deleted_count > 1).then(|| "projection_group".to_string()),
        })
    }

    /// Truncate the projected message timeline: delete every `messages` row of
    /// `session_id` with `seq >= from_seq` (inclusive), along with its
    /// `message_search` rows and matching queued prompts, writing tombstones.
    /// `from_seq` must be `>= 0` (`StoreError::InvalidEvent` otherwise).
    pub async fn truncate_messages(
        &self,
        session_id: &str,
        from_seq: i64,
    ) -> Result<MessageDeleteOutcome> {
        if from_seq < 0 {
            return Err(crate::StoreError::InvalidEvent(format!(
                "from_seq must be >= 0 (got {from_seq})"
            )));
        }
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(
            "SELECT id, seq, local_id FROM messages \
             WHERE session_id = ? AND seq >= ? ORDER BY seq ASC, id ASC FOR UPDATE",
        )
        .bind(session_id)
        .bind(from_seq)
        .fetch_all(&mut *tx)
        .await?;
        let deleted_ids = delete_message_rows(&mut tx, session_id, &rows).await?;
        tx.commit().await?;
        let deleted_count = deleted_ids.len() as u64;
        Ok(MessageDeleteOutcome {
            deleted_message_ids: deleted_ids,
            deleted_count,
            expanded_reason: None,
        })
    }

    /// Delete every projected message of `session_id` created after
    /// `created_through` (strictly later), along with its search rows,
    /// matching queued prompts and tombstones. A rewind to an event seq
    /// uses this with the timestamp of its last kept event, the same
    /// cut-off a fork at that seq applies to the rows it copies.
    pub async fn truncate_messages_after(
        &self,
        session_id: &str,
        created_through: i64,
    ) -> Result<MessageDeleteOutcome> {
        let mut tx = self.pool.begin().await?;
        let rows = sqlx::query(
            "SELECT id, seq, local_id FROM messages \
             WHERE session_id = ? AND created_at > ? ORDER BY seq ASC, id ASC FOR UPDATE",
        )
        .bind(session_id)
        .bind(created_through)
        .fetch_all(&mut *tx)
        .await?;
        let deleted_ids = delete_message_rows(&mut tx, session_id, &rows).await?;
        tx.commit().await?;
        let deleted_count = deleted_ids.len() as u64;
        Ok(MessageDeleteOutcome {
            deleted_message_ids: deleted_ids,
            deleted_count,
            expanded_reason: None,
        })
    }

    /// List tombstones recorded by message deletion (diagnostics / tests).
    pub async fn list_deleted_message_ids(&self, session_id: &str) -> Result<Vec<String>> {
        let rows = sqlx::query(
            "SELECT message_id FROM deleted_messages WHERE session_id = ? ORDER BY seq ASC, message_id ASC",
        )
        .bind(session_id)
        .fetch_all(&self.pool)
        .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row.try_get("message_id")?);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_text_from_supported_content_shapes() {
        assert_eq!(
            extract_searchable_text(&json!({"type": "text", "text": "你好 world"})),
            "你好 world"
        );
        assert_eq!(
            extract_searchable_text(&json!("plain string")),
            "plain string"
        );
        assert_eq!(
            extract_searchable_text(&json!([
                {"type": "text", "text": "第一段"},
                {"type": "tool_use", "name": "Bash", "input": {"command": "ls"}},
                {"type": "text", "text": "第二段"}
            ])),
            "第一段\n第二段"
        );
        // Nested wrappers are walked; JSON keys / tags are never indexed.
        assert_eq!(
            extract_searchable_text(&json!({"content": [{"blocks": [{"text": "nested"}]}]})),
            "nested"
        );
        // No text anywhere -> empty (caller skips writing an index row).
        assert_eq!(
            extract_searchable_text(&json!({"type": "tool_use", "id": "t1"})),
            ""
        );
        assert_eq!(extract_searchable_text(&json!(42)), "");
        assert_eq!(extract_searchable_text(&json!("")), "");
        assert_eq!(
            extract_searchable_text(&json!({"type": "text", "text": "   "})),
            ""
        );
    }
}
