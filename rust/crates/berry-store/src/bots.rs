//! Bots: a long-running agent its owner talks to, the ledger of its work, and
//! the receipts that bring a worker's reply back.

use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

const BOT_COLUMNS: &str = "id, namespace, name, purpose, machine_id, home_dir, agent, model, permission_mode, \
     home_chat_session_id, state, last_error, paused_tasks, created_at, updated_at";
const ITEM_COLUMNS: &str = "id, bot_id, session_id, number, title, status, detail, ask, snoozed_until, \
     worker_session_id, created_at, updated_at";
const EVENT_COLUMNS: &str = "id, item_id, seq, kind, actor, text, created_at";
const RECEIPT_COLUMNS: &str = "id, namespace, child_session_id, parent_session_id, task_local_id, kind, state, \
     outcome, created_at, delivered_at";

/// The latest events of one item the hub hands out.
pub const BOT_ITEM_EVENTS_LIMIT: i64 = 200;
/// An item still in play: not `done`, not `canceled`.
pub const OPEN_ITEM_STATUSES: [&str; 4] = ["planned", "working", "waiting", "needs_you"];

/// One bot.
#[derive(Debug, Clone)]
pub struct BotRow {
    pub id: String,
    pub namespace: String,
    pub name: String,
    pub purpose: String,
    pub machine_id: String,
    pub home_dir: String,
    pub agent: String,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub home_chat_session_id: Option<String>,
    /// `creating` | `active` | `paused` | `archived` | `failed`.
    pub state: String,
    pub last_error: Option<String>,
    /// A JSON array of the home chat's schedules as they were when the bot
    /// was paused.
    pub paused_tasks: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A bot as its creator states it.
#[derive(Debug, Clone)]
pub struct NewBot {
    pub id: String,
    pub namespace: String,
    pub name: String,
    pub purpose: String,
    pub machine_id: String,
    pub home_dir: String,
    pub agent: String,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    pub home_chat_session_id: Option<String>,
    pub created_at: Option<i64>,
}

/// What may change on a bot; `None` leaves a field as it was.
#[derive(Debug, Clone, Default)]
pub struct BotPatch {
    pub purpose: Option<String>,
    pub state: Option<String>,
    pub last_error: Option<Option<String>>,
    pub paused_tasks: Option<Value>,
    pub home_chat_session_id: Option<Option<String>>,
}

/// One item of a bot's ledger.
#[derive(Debug, Clone)]
pub struct BotItemRow {
    pub id: String,
    pub bot_id: String,
    /// The bot chat that owns the item (today: always the home chat).
    pub session_id: String,
    pub number: i32,
    pub title: String,
    /// `planned` | `working` | `waiting` | `needs_you` | `done` | `canceled`.
    pub status: String,
    pub detail: String,
    /// A JSON question (`question`, `options?`, `recommended?`) while the
    /// item waits on the owner.
    pub ask: Option<Value>,
    pub snoozed_until: Option<i64>,
    pub worker_session_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// An item as its writer states it.
#[derive(Debug, Clone)]
pub struct NewBotItem {
    /// The writer's own id; one is generated when `None`.
    pub id: Option<String>,
    pub bot_id: String,
    pub session_id: String,
    pub title: String,
    pub status: String,
    pub detail: String,
    pub worker_session_id: Option<String>,
    pub created_at: Option<i64>,
}

/// One line of an item's log.
#[derive(Debug, Clone)]
pub struct BotItemEventRow {
    pub id: i64,
    pub item_id: String,
    pub seq: i32,
    /// `created` | `status` | `comment` | `ask` | `answered` | `linked` | `unlinked` | `updated`.
    pub kind: String,
    /// `bot` | `user` | `system`.
    pub actor: String,
    pub text: String,
    pub created_at: i64,
}

/// A log line to write with a change.
#[derive(Debug, Clone)]
pub struct NewBotItemEvent {
    pub kind: String,
    pub actor: String,
    pub text: String,
    pub created_at: Option<i64>,
}

/// What may change on an item; `None` leaves a field as it was. The event,
/// when there is one, is written in the same transaction as the change.
#[derive(Debug, Clone, Default)]
pub struct BotItemPatch {
    pub title: Option<String>,
    pub detail: Option<String>,
    pub status: Option<String>,
    pub snoozed_until: Option<Option<i64>>,
    pub worker_session_id: Option<Option<String>>,
    pub ask: Option<Option<Value>>,
    pub event: Option<NewBotItemEvent>,
}

/// One "tell the parent when the child ends the turn its message started".
#[derive(Debug, Clone)]
pub struct SessionReceiptRow {
    pub id: String,
    pub namespace: String,
    pub child_session_id: String,
    pub parent_session_id: String,
    /// The client message id of the message this receipt is the answer to.
    pub task_local_id: String,
    /// `turn_end`.
    pub kind: String,
    /// `pending` | `delivering` | `delivered` | `failed` | `expired`.
    pub state: String,
    /// What was found when the receipt settled, as JSON.
    pub outcome: Option<Value>,
    pub created_at: i64,
    pub delivered_at: Option<i64>,
}

/// A receipt as its writer states it.
#[derive(Debug, Clone)]
pub struct NewSessionReceipt {
    pub namespace: String,
    pub child_session_id: String,
    pub parent_session_id: String,
    pub task_local_id: String,
    pub kind: String,
}

fn json_column(raw: Option<String>, empty: Value) -> Result<Value> {
    match raw {
        Some(raw) if !raw.trim().is_empty() => Ok(serde_json::from_str(&raw)?),
        _ => Ok(empty),
    }
}

fn row_to_bot(row: &MySqlRow) -> Result<BotRow> {
    Ok(BotRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        name: row.try_get("name")?,
        purpose: row.try_get("purpose")?,
        machine_id: row.try_get("machine_id")?,
        home_dir: row.try_get("home_dir")?,
        agent: row.try_get("agent")?,
        model: row.try_get("model")?,
        permission_mode: row.try_get("permission_mode")?,
        home_chat_session_id: row.try_get("home_chat_session_id")?,
        state: row.try_get("state")?,
        last_error: row.try_get("last_error")?,
        paused_tasks: json_column(row.try_get("paused_tasks")?, Value::Array(Vec::new()))?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn row_to_item(row: &MySqlRow) -> Result<BotItemRow> {
    Ok(BotItemRow {
        id: row.try_get("id")?,
        bot_id: row.try_get("bot_id")?,
        session_id: row.try_get("session_id")?,
        number: row.try_get("number")?,
        title: row.try_get("title")?,
        status: row.try_get("status")?,
        detail: row.try_get("detail")?,
        ask: match row.try_get::<Option<String>, _>("ask")? {
            Some(raw) if !raw.trim().is_empty() => Some(serde_json::from_str(&raw)?),
            _ => None,
        },
        snoozed_until: row.try_get("snoozed_until")?,
        worker_session_id: row.try_get("worker_session_id")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn row_to_event(row: &MySqlRow) -> Result<BotItemEventRow> {
    Ok(BotItemEventRow {
        id: row.try_get("id")?,
        item_id: row.try_get("item_id")?,
        seq: row.try_get("seq")?,
        kind: row.try_get("kind")?,
        actor: row.try_get("actor")?,
        text: row.try_get("text")?,
        created_at: row.try_get("created_at")?,
    })
}

fn row_to_receipt(row: &MySqlRow) -> Result<SessionReceiptRow> {
    Ok(SessionReceiptRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        child_session_id: row.try_get("child_session_id")?,
        parent_session_id: row.try_get("parent_session_id")?,
        task_local_id: row.try_get("task_local_id")?,
        kind: row.try_get("kind")?,
        state: row.try_get("state")?,
        outcome: match row.try_get::<Option<String>, _>("outcome")? {
            Some(raw) if !raw.trim().is_empty() => Some(serde_json::from_str(&raw)?),
            _ => None,
        },
        created_at: row.try_get("created_at")?,
        delivered_at: row.try_get("delivered_at")?,
    })
}

fn json_text(value: &Value) -> Result<String> {
    Ok(serde_json::to_string(value)?)
}

impl Store {
    /// The bots of a namespace (every namespace for `None`), newest first.
    /// Archived ones are left out unless asked for.
    pub async fn list_bots(
        &self,
        namespace: Option<&str>,
        include_archived: bool,
    ) -> Result<Vec<BotRow>> {
        let mut sql = format!("SELECT {BOT_COLUMNS} FROM bots WHERE (? IS NULL OR namespace = ?)");
        if !include_archived {
            sql.push_str(" AND state <> 'archived'");
        }
        sql.push_str(" ORDER BY created_at DESC, id DESC");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(namespace)
            .bind(namespace)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_bot).collect()
    }

    pub async fn get_bot(&self, id: &str) -> Result<Option<BotRow>> {
        let sql = format!("SELECT {BOT_COLUMNS} FROM bots WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_bot).transpose()
    }

    /// The bot whose home chat is this session.
    pub async fn get_bot_by_home_chat(&self, session_id: &str) -> Result<Option<BotRow>> {
        let sql = format!("SELECT {BOT_COLUMNS} FROM bots WHERE home_chat_session_id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_bot).transpose()
    }

    /// The home chats of these bots, by bot id (a bot without one is left out).
    pub async fn bot_home_chats(
        &self,
        ids: &[&str],
    ) -> Result<std::collections::HashMap<String, String>> {
        if ids.is_empty() {
            return Ok(std::collections::HashMap::new());
        }
        let marks = vec!["?"; ids.len()].join(", ");
        let sql = format!(
            "SELECT id, home_chat_session_id FROM bots WHERE id IN ({marks}) AND home_chat_session_id IS NOT NULL"
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        for id in ids {
            query = query.bind(id);
        }
        let rows = query.fetch_all(&self.pool).await?;
        rows.iter()
            .map(|row| Ok((row.try_get("id")?, row.try_get("home_chat_session_id")?)))
            .collect()
    }

    /// Whether a live bot (`creating`, `active` or `paused`) of the namespace
    /// already has this name. The collation is case-insensitive, as the rule is.
    pub async fn bot_name_taken(&self, namespace: &str, name: &str) -> Result<bool> {
        let taken: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM bots WHERE namespace = ? AND name = ? \
             AND state IN ('creating', 'active', 'paused')",
        )
        .bind(namespace)
        .bind(name)
        .fetch_one(&self.pool)
        .await?;
        Ok(taken > 0)
    }

    /// Insert a bot. A taken id or home chat is [`StoreError::Conflict`].
    pub async fn insert_bot(&self, new: NewBot) -> Result<BotRow> {
        let now = now_ms();
        let created_at = new.created_at.unwrap_or(now);
        let inserted = sqlx::query(
            "INSERT INTO bots (id, namespace, name, purpose, machine_id, home_dir, agent, model, permission_mode, \
             home_chat_session_id, state, last_error, paused_tasks, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'creating', NULL, '[]', ?, ?)",
        )
        .bind(&new.id)
        .bind(&new.namespace)
        .bind(&new.name)
        .bind(&new.purpose)
        .bind(&new.machine_id)
        .bind(&new.home_dir)
        .bind(&new.agent)
        .bind(&new.model)
        .bind(&new.permission_mode)
        .bind(&new.home_chat_session_id)
        .bind(created_at)
        .bind(now)
        .execute(&self.pool)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
                return Err(StoreError::Conflict(format!(
                    "bot {} already exists",
                    new.id
                )));
            }
            Err(err) => return Err(err.into()),
        }
        self.get_bot(&new.id)
            .await?
            .ok_or_else(|| StoreError::Conflict("bot vanished after insert".into()))
    }

    /// Change a bot. `Ok(None)` when there is no such bot.
    pub async fn update_bot(&self, id: &str, patch: BotPatch) -> Result<Option<BotRow>> {
        let mut sets: Vec<&'static str> = Vec::new();
        if patch.purpose.is_some() {
            sets.push("purpose = ?");
        }
        if patch.state.is_some() {
            sets.push("state = ?");
        }
        if patch.last_error.is_some() {
            sets.push("last_error = ?");
        }
        if patch.paused_tasks.is_some() {
            sets.push("paused_tasks = ?");
        }
        if patch.home_chat_session_id.is_some() {
            sets.push("home_chat_session_id = ?");
        }
        if sets.is_empty() {
            return self.get_bot(id).await;
        }
        let mut query = sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE bots SET {}, updated_at = ? WHERE id = ?",
            sets.join(", ")
        )));
        if let Some(purpose) = patch.purpose {
            query = query.bind(purpose);
        }
        if let Some(state) = patch.state {
            query = query.bind(state);
        }
        if let Some(last_error) = patch.last_error {
            query = query.bind(last_error);
        }
        if let Some(paused_tasks) = patch.paused_tasks {
            query = query.bind(json_text(&paused_tasks)?);
        }
        if let Some(home_chat) = patch.home_chat_session_id {
            query = query.bind(home_chat);
        }
        query.bind(now_ms()).bind(id).execute(&self.pool).await?;
        self.get_bot(id).await
    }

    /// Bots still `creating` from before `before_ms`: a process that died
    /// mid-creation. How many were marked failed.
    pub async fn fail_stale_creating_bots(&self, before_ms: i64) -> Result<u64> {
        let done = sqlx::query(
            "UPDATE bots SET state = 'failed', \
             last_error = 'Its home chat was not opened in time; create the bot again under this name.', \
             paused_tasks = '[]', updated_at = ? \
             WHERE state = 'creating' AND created_at < ?",
        )
        .bind(now_ms())
        .bind(before_ms)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected())
    }

    /// The bot's items, oldest first.
    pub async fn list_bot_items(&self, bot_id: &str) -> Result<Vec<BotItemRow>> {
        let sql =
            format!("SELECT {ITEM_COLUMNS} FROM bot_items WHERE bot_id = ? ORDER BY number ASC");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(bot_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_item).collect()
    }

    pub async fn get_bot_item(&self, id: &str) -> Result<Option<BotItemRow>> {
        let sql = format!("SELECT {ITEM_COLUMNS} FROM bot_items WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_item).transpose()
    }

    /// The bot's item of this number.
    pub async fn get_bot_item_by_number(
        &self,
        bot_id: &str,
        number: i32,
    ) -> Result<Option<BotItemRow>> {
        let sql = format!("SELECT {ITEM_COLUMNS} FROM bot_items WHERE bot_id = ? AND number = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(bot_id)
            .bind(number)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_item).transpose()
    }

    /// The open items (`planned`, `working`, `waiting`, `needs_you`) a session
    /// is the worker of.
    pub async fn list_open_items_of_worker(&self, session_id: &str) -> Result<Vec<BotItemRow>> {
        let sql = format!(
            "SELECT {ITEM_COLUMNS} FROM bot_items WHERE worker_session_id = ? \
             AND status IN ('planned', 'working', 'waiting', 'needs_you') ORDER BY number ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(session_id)
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_item).collect()
    }

    /// Add an item with its first log line, in one transaction. The number
    /// follows the bot's last one; the bot's row is locked while it is read,
    /// so two adds cannot take the same number.
    pub async fn insert_bot_item(
        &self,
        new: NewBotItem,
        actor: &str,
        created_event: Option<NewBotItemEvent>,
    ) -> Result<(BotItemRow, BotItemEventRow)> {
        let id = new
            .id
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| gen_id("item"));
        let now = now_ms();
        let created_at = new.created_at.unwrap_or(now);
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT id FROM bots WHERE id = ? FOR UPDATE")
            .bind(&new.bot_id)
            .execute(&mut *tx)
            .await?;
        let last: Option<i32> =
            sqlx::query_scalar("SELECT MAX(number) FROM bot_items WHERE bot_id = ?")
                .bind(&new.bot_id)
                .fetch_one(&mut *tx)
                .await?;
        let number = last.unwrap_or(0) + 1;
        let inserted = sqlx::query(
            "INSERT INTO bot_items (id, bot_id, session_id, number, title, status, detail, ask, snoozed_until, \
             worker_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&new.bot_id)
        .bind(&new.session_id)
        .bind(number)
        .bind(&new.title)
        .bind(&new.status)
        .bind(&new.detail)
        .bind(&new.worker_session_id)
        .bind(created_at)
        .bind(now)
        .execute(&mut *tx)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
                return Err(StoreError::Conflict(format!("item {id} already exists")));
            }
            Err(err) => return Err(err.into()),
        }
        let first = created_event.unwrap_or(NewBotItemEvent {
            kind: "created".into(),
            actor: actor.into(),
            text: String::new(),
            created_at: None,
        });
        sqlx::query(
            "INSERT INTO bot_item_events (item_id, seq, kind, actor, text, created_at) VALUES (?, 1, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&first.kind)
        .bind(&first.actor)
        .bind(&first.text)
        .bind(first.created_at.unwrap_or(created_at))
        .execute(&mut *tx)
        .await?;
        if let Some(worker) = new.worker_session_id.as_deref()
            && !worker.is_empty()
        {
            sqlx::query(
                "INSERT INTO bot_item_events (item_id, seq, kind, actor, text, created_at) VALUES (?, 2, 'linked', ?, ?, ?)",
            )
            .bind(&id)
            .bind(actor)
            .bind(worker)
            .bind(created_at)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        let item = self
            .get_bot_item(&id)
            .await?
            .ok_or_else(|| StoreError::Conflict("item vanished after insert".into()))?;
        let event = self
            .list_bot_item_events(&id)
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| StoreError::Conflict("item log vanished after insert".into()))?;
        Ok((item, event))
    }

    /// Change an item and, when the patch carries one, write its log line —
    /// in one transaction, the item locked while it is read. `Ok(None)` when
    /// there is no such item.
    pub async fn update_bot_item(
        &self,
        id: &str,
        patch: BotItemPatch,
    ) -> Result<Option<(BotItemRow, Option<BotItemEventRow>)>> {
        let mut tx = self.pool.begin().await?;
        let sql = format!("SELECT {ITEM_COLUMNS} FROM bot_items WHERE id = ? FOR UPDATE");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(current) = row.as_ref().map(row_to_item).transpose()? else {
            return Ok(None);
        };
        let now = now_ms();
        let title = patch.title.unwrap_or(current.title);
        let detail = patch.detail.unwrap_or(current.detail);
        let status = patch.status.unwrap_or(current.status);
        let snoozed_until = patch.snoozed_until.unwrap_or(current.snoozed_until);
        let worker_session_id = patch.worker_session_id.unwrap_or(current.worker_session_id);
        let ask = patch.ask.unwrap_or(current.ask);
        sqlx::query(
            "UPDATE bot_items SET title = ?, detail = ?, status = ?, ask = ?, snoozed_until = ?, \
             worker_session_id = ?, updated_at = ? WHERE id = ?",
        )
        .bind(&title)
        .bind(&detail)
        .bind(&status)
        .bind(match &ask {
            Some(ask) => Some(json_text(ask)?),
            None => None,
        })
        .bind(snoozed_until)
        .bind(&worker_session_id)
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await?;
        let mut event = None;
        if let Some(new) = patch.event {
            let last: Option<i32> =
                sqlx::query_scalar("SELECT MAX(seq) FROM bot_item_events WHERE item_id = ?")
                    .bind(id)
                    .fetch_one(&mut *tx)
                    .await?;
            let seq = last.unwrap_or(0) + 1;
            let created_at = new.created_at.unwrap_or(now);
            let done = sqlx::query(
                "INSERT INTO bot_item_events (item_id, seq, kind, actor, text, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(seq)
            .bind(&new.kind)
            .bind(&new.actor)
            .bind(&new.text)
            .bind(created_at)
            .execute(&mut *tx)
            .await?;
            event = Some(BotItemEventRow {
                id: done.last_insert_id() as i64,
                item_id: id.to_string(),
                seq,
                kind: new.kind,
                actor: new.actor,
                text: new.text,
                created_at,
            });
        }
        tx.commit().await?;
        let item = self
            .get_bot_item(id)
            .await?
            .ok_or_else(|| StoreError::Conflict("item vanished after update".into()))?;
        Ok(Some((item, event)))
    }

    /// An item's latest log lines (at most [`BOT_ITEM_EVENTS_LIMIT`]), oldest
    /// first.
    pub async fn list_bot_item_events(&self, item_id: &str) -> Result<Vec<BotItemEventRow>> {
        let sql = format!(
            "SELECT {EVENT_COLUMNS} FROM bot_item_events WHERE item_id = ? ORDER BY seq DESC LIMIT ?"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(item_id)
            .bind(BOT_ITEM_EVENTS_LIMIT)
            .fetch_all(&self.pool)
            .await?;
        let mut events: Vec<BotItemEventRow> =
            rows.iter().map(row_to_event).collect::<Result<_>>()?;
        events.reverse();
        Ok(events)
    }

    /// Insert a receipt. The same (child, parent, message) twice is
    /// [`StoreError::Conflict`].
    pub async fn insert_session_receipt(
        &self,
        new: NewSessionReceipt,
    ) -> Result<SessionReceiptRow> {
        let id = gen_id("rcpt");
        let inserted = sqlx::query(
            "INSERT INTO session_receipts (id, namespace, child_session_id, parent_session_id, task_local_id, kind, state, \
             outcome, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)",
        )
        .bind(&id)
        .bind(&new.namespace)
        .bind(&new.child_session_id)
        .bind(&new.parent_session_id)
        .bind(&new.task_local_id)
        .bind(&new.kind)
        .bind(now_ms())
        .execute(&self.pool)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
                return Err(StoreError::Conflict("this reply is already awaited".into()));
            }
            Err(err) => return Err(err.into()),
        }
        self.get_session_receipt(&id)
            .await?
            .ok_or_else(|| StoreError::Conflict("receipt vanished after insert".into()))
    }

    pub async fn get_session_receipt(&self, id: &str) -> Result<Option<SessionReceiptRow>> {
        let sql = format!("SELECT {RECEIPT_COLUMNS} FROM session_receipts WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_receipt).transpose()
    }

    /// The receipt for this (child, parent, message), when one is registered.
    pub async fn find_session_receipt(
        &self,
        child_session_id: &str,
        parent_session_id: &str,
        task_local_id: &str,
    ) -> Result<Option<SessionReceiptRow>> {
        let sql = format!(
            "{RECEIPT_COLUMNS} FROM session_receipts WHERE child_session_id = ? AND parent_session_id = ? AND task_local_id = ?"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(format!("SELECT {sql}")))
            .bind(child_session_id)
            .bind(parent_session_id)
            .bind(task_local_id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_receipt).transpose()
    }

    /// The receipts of a parent (the bot that awaits replies) and/or a child
    /// (the worker whose turn is awaited), in the states named.
    pub async fn list_session_receipts(
        &self,
        parent_session_id: Option<&str>,
        child_session_id: Option<&str>,
        states: Option<&[&str]>,
    ) -> Result<Vec<SessionReceiptRow>> {
        let mut sql = format!(
            "SELECT {RECEIPT_COLUMNS} FROM session_receipts WHERE (? IS NULL OR parent_session_id = ?) \
             AND (? IS NULL OR child_session_id = ?)"
        );
        if let Some(states) = states
            && !states.is_empty()
        {
            let marks = vec!["?"; states.len()].join(", ");
            sql.push_str(&format!(" AND state IN ({marks})"));
        }
        sql.push_str(" ORDER BY created_at ASC, id ASC");
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(parent_session_id)
            .bind(parent_session_id)
            .bind(child_session_id)
            .bind(child_session_id);
        if let Some(states) = states {
            for state in states {
                query = query.bind(state);
            }
        }
        let rows = query.fetch_all(&self.pool).await?;
        rows.iter().map(row_to_receipt).collect()
    }

    /// How many receipts of a parent are not settled yet.
    pub async fn count_pending_session_receipts(&self, parent_session_id: &str) -> Result<i64> {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM session_receipts WHERE parent_session_id = ? \
             AND state IN ('pending', 'delivering')",
        )
        .bind(parent_session_id)
        .fetch_one(&self.pool)
        .await
        .map_err(Into::into)
    }

    /// Settle or move a receipt; `outcome` and `delivered_at` are left as
    /// they are when `None`. `Ok(false)` when there is no such receipt.
    pub async fn set_session_receipt_state(
        &self,
        id: &str,
        state: &str,
        outcome: Option<&Value>,
        delivered_at: Option<i64>,
    ) -> Result<bool> {
        let done = sqlx::query(
            "UPDATE session_receipts SET state = ?, outcome = COALESCE(?, outcome), \
             delivered_at = COALESCE(?, delivered_at) WHERE id = ?",
        )
        .bind(state)
        .bind(match outcome {
            Some(outcome) => Some(json_text(outcome)?),
            None => None,
        })
        .bind(delivered_at)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected() > 0)
    }

    /// Receipts settled before `before_ms`: how many were deleted.
    pub async fn delete_settled_session_receipts_before(&self, before_ms: i64) -> Result<u64> {
        let done = sqlx::query(
            "DELETE FROM session_receipts WHERE state IN ('delivered', 'failed', 'expired') AND created_at < ?",
        )
        .bind(before_ms)
        .execute(&self.pool)
        .await?;
        Ok(done.rows_affected())
    }

    /// The open items a worker is attached to.
    pub async fn list_open_items_for_worker(
        &self,
        worker_session_id: &str,
    ) -> Result<Vec<BotItemRow>> {
        let sql = format!(
            "SELECT {ITEM_COLUMNS} FROM bot_items WHERE worker_session_id = ? ORDER BY number ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(worker_session_id)
            .fetch_all(&self.pool)
            .await?;
        let mut items: Vec<BotItemRow> = rows.iter().map(row_to_item).collect::<Result<_>>()?;
        items.retain(|item| OPEN_ITEM_STATUSES.contains(&item.status.as_str()));
        Ok(items)
    }
}
