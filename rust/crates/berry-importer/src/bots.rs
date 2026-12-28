//! The old hub's bots (G-05, H-15), brought over as they were: the bots,
//! the ledger of their work with its log, and the receipts still waited on.
//!
//! A bot keeps its id and name; its home chat is the session of the same id
//! on the new hub. A bot still being made when the old hub stopped is
//! failed, as the new hub fails its own; a bot whose home chat did not come
//! over is failed too, and says so — unless its owner had archived it: it
//! stays archived. A receipt comes over only while something still waits on
//! it — the new hub looks at it at its start.

use std::collections::HashMap;
use std::path::Path;
use std::time::Instant;

use serde_json::{Map, Value};
use sqlx::Row;

use crate::legacy_sqlite::LegacyReader;
use crate::{ImportError, ImportReport};

/// What the old hub said of a bot whose creation never finished.
const CREATION_FAILED: &str =
    "Its home chat was not opened in time; create the bot again under this name.";
/// What is said of a bot whose home chat is not on this hub.
const HOME_NOT_IMPORTED: &str = "Its home chat was not brought over to this hub. Archive this bot and create a new one; its ledger is kept.";

/// Bring the old hub's bots over. `dry_run` only counts.
pub async fn import_legacy_bots_async(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let reader = LegacyReader::open(sqlite_path)?;
    let bots = reader.read_table("bots")?;
    let items = reader.read_table("bot_items")?;
    let events = reader.read_table("bot_item_events")?;
    let receipts = reader.read_table("session_receipts")?;
    let mut report = ImportReport {
        warnings: reader.warnings().to_vec(),
        dry_run,
        bots_total: bots.len() as u64,
        bot_items_total: items.len() as u64,
        bot_item_events_total: events.len() as u64,
        receipts_total: receipts.len() as u64,
        ..Default::default()
    };
    if dry_run {
        report.duration_ms = start.elapsed().as_millis() as u64;
        return Ok(report);
    }

    let store = berry_store::Store::connect_and_migrate(mysql_url).await?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut namespaces: HashMap<String, Option<String>> = HashMap::new();

    let mut home_chats_missing = 0u64;
    let mut creating = 0u64;
    let mut imported_bots: HashMap<String, ()> = HashMap::new();
    for bot in &bots {
        let id = key(bot, "id");
        let home = text(bot, "home_chat_session_id");
        let home_known = match home.as_deref() {
            Some(home) if !home.is_empty() => session_namespace(&store, &mut namespaces, home)
                .await?
                .is_some(),
            _ => false,
        };
        let (state, last_error, home) = match (text(bot, "state").as_deref(), home_known) {
            (Some("creating"), _) => {
                creating += 1;
                (
                    "failed".to_string(),
                    Some(CREATION_FAILED.to_string()),
                    None,
                )
            }
            // An archived bot stays as its owner left it. Its home chat may
            // not have come over (an older machine's); that is no fault of it.
            (Some("archived"), _) => (
                "archived".to_string(),
                text(bot, "last_error"),
                home.filter(|_| home_known),
            ),
            (_, false) if home.is_some() => {
                home_chats_missing += 1;
                (
                    "failed".to_string(),
                    Some(HOME_NOT_IMPORTED.to_string()),
                    None,
                )
            }
            (state, true) => (
                state.unwrap_or("active").to_string(),
                text(bot, "last_error"),
                home,
            ),
            // A bot that already failed keeps what was said of it.
            (state, _) => (
                state.unwrap_or("failed").to_string(),
                text(bot, "last_error"),
                home,
            ),
        };
        let paused_tasks = text(bot, "paused_tasks").unwrap_or_else(|| "[]".to_string());
        let created_at = integer(bot, "created_at").unwrap_or(now);
        sqlx::query(
            "INSERT INTO bots (id, namespace, name, purpose, machine_id, home_dir, agent, model, permission_mode, \
             home_chat_session_id, state, last_error, paused_tasks, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(&id)
        .bind(text(bot, "namespace").unwrap_or_else(|| "default".to_string()))
        .bind(text(bot, "name").unwrap_or_default())
        .bind(text(bot, "purpose").unwrap_or_default())
        .bind(text(bot, "machine_id").unwrap_or_default())
        .bind(text(bot, "home_dir").unwrap_or_default())
        .bind(text(bot, "agent").unwrap_or_else(|| "claude".to_string()))
        .bind(text(bot, "model").filter(|m| !m.is_empty()))
        .bind(text(bot, "permission_mode").filter(|m| !m.is_empty()))
        .bind(home)
        .bind(state)
        .bind(last_error)
        .bind(paused_tasks)
        .bind(created_at)
        .bind(integer(bot, "updated_at").unwrap_or(created_at))
        .execute(store.pool())
        .await?;
        report.bots_imported += 1;
        imported_bots.insert(id, ());
    }

    let mut imported_items: HashMap<String, ()> = HashMap::new();
    let mut items_without_bot = 0u64;
    for item in &items {
        let bot_id = key(item, "bot_id");
        if !imported_bots.contains_key(&bot_id) {
            // The bot was not imported now (and is not on this hub under that id).
            let known: Option<String> = sqlx::query("SELECT id FROM bots WHERE id = ?")
                .bind(&bot_id)
                .fetch_optional(store.pool())
                .await?
                .map(|row| row.try_get::<String, _>("id"))
                .transpose()?;
            if known.is_none() {
                items_without_bot += 1;
                continue;
            }
        }
        let id = key(item, "id");
        let created_at = integer(item, "created_at").unwrap_or(now);
        sqlx::query(
            "INSERT INTO bot_items (id, bot_id, session_id, number, title, status, detail, ask, snoozed_until, \
             worker_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(&id)
        .bind(&bot_id)
        .bind(text(item, "session_id").unwrap_or_default())
        .bind(integer(item, "number").unwrap_or(0))
        .bind(text(item, "title").unwrap_or_default())
        .bind(text(item, "status").unwrap_or_else(|| "planned".to_string()))
        .bind(text(item, "detail").unwrap_or_default())
        .bind(text(item, "ask"))
        .bind(integer(item, "snoozed_until"))
        .bind(text(item, "worker_session_id").filter(|s| !s.is_empty()))
        .bind(created_at)
        .bind(integer(item, "updated_at").unwrap_or(created_at))
        .execute(store.pool())
        .await?;
        report.bot_items_imported += 1;
        imported_items.insert(id, ());
    }

    let mut events_without_item = 0u64;
    for event in &events {
        let item_id = key(event, "item_id");
        if !imported_items.contains_key(&item_id) {
            // The item is on this hub from an earlier import, or is not here at all.
            let known: Option<String> = sqlx::query("SELECT id FROM bot_items WHERE id = ?")
                .bind(&item_id)
                .fetch_optional(store.pool())
                .await?
                .map(|row| row.try_get::<String, _>("id"))
                .transpose()?;
            if known.is_none() {
                events_without_item += 1;
                continue;
            }
        }
        let Some(id) = integer(event, "id") else {
            events_without_item += 1;
            continue;
        };
        sqlx::query(
            "INSERT INTO bot_item_events (id, item_id, seq, kind, actor, text, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(id)
        .bind(&item_id)
        .bind(integer(event, "seq").unwrap_or(0))
        .bind(text(event, "kind").unwrap_or_else(|| "updated".to_string()))
        .bind(text(event, "actor").unwrap_or_else(|| "user".to_string()))
        .bind(text(event, "text").unwrap_or_default())
        .bind(integer(event, "created_at").unwrap_or(now))
        .execute(store.pool())
        .await?;
        report.bot_item_events_imported += 1;
    }

    let mut receipts_settled = 0u64;
    let mut receipts_without_sessions = 0u64;
    for receipt in &receipts {
        // Only what still waits on something comes over; the new hub looks at it.
        if !matches!(
            text(receipt, "state").as_deref(),
            Some("pending" | "delivering")
        ) {
            receipts_settled += 1;
            continue;
        }
        let child = key(receipt, "child_session_id");
        let parent = key(receipt, "parent_session_id");
        let Some(namespace) = session_namespace(&store, &mut namespaces, &parent).await? else {
            receipts_without_sessions += 1;
            continue;
        };
        if session_namespace(&store, &mut namespaces, &child)
            .await?
            .is_none()
        {
            receipts_without_sessions += 1;
            continue;
        }
        let created_at = integer(receipt, "created_at").unwrap_or(now);
        sqlx::query(
            "INSERT INTO session_receipts (id, namespace, child_session_id, parent_session_id, task_local_id, kind, \
             state, outcome, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?) \
             ON DUPLICATE KEY UPDATE id = id",
        )
        .bind(text(receipt, "id"))
        .bind(&namespace)
        .bind(&child)
        .bind(&parent)
        .bind(text(receipt, "task_local_id").unwrap_or_default())
        .bind(text(receipt, "kind").unwrap_or_else(|| "turn_end".to_string()))
        .bind(created_at)
        .bind(integer(receipt, "delivered_at"))
        .execute(store.pool())
        .await?;
        report.receipts_imported += 1;
    }

    if creating > 0 {
        report.warnings.push(format!(
            "{creating} bot(s) still being made when the old hub stopped were marked failed"
        ));
    }
    if home_chats_missing > 0 {
        report.warnings.push(format!(
            "{home_chats_missing} bot(s) have a home chat that was not imported; they were marked failed"
        ));
    }
    if items_without_bot > 0 {
        report.warnings.push(format!(
            "{items_without_bot} ledger item(s) belong to a bot that was not imported"
        ));
    }
    if events_without_item > 0 {
        report.warnings.push(format!(
            "{events_without_item} ledger event(s) belong to an item that was not imported"
        ));
    }
    if receipts_settled > 0 {
        report.warnings.push(format!(
            "{receipts_settled} receipt(s) already settled were left behind"
        ));
    }
    if receipts_without_sessions > 0 {
        report.warnings.push(format!(
            "{receipts_without_sessions} receipt(s) name a session that was not imported"
        ));
    }
    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}

/// A column's text (blank as nothing), or `None`.
fn text(record: &Map<String, Value>, column: &str) -> Option<String> {
    match record.get(column) {
        Some(Value::String(text)) => (!text.trim().is_empty()).then(|| text.clone()),
        Some(Value::Number(number)) => Some(number.to_string()),
        _ => None,
    }
}

/// A column that identifies its row: its text, blank or not.
fn key(record: &Map<String, Value>, column: &str) -> String {
    text(record, column).unwrap_or_default()
}

/// A column's integer, or `None`.
fn integer(record: &Map<String, Value>, column: &str) -> Option<i64> {
    match record.get(column) {
        Some(Value::Number(number)) => number.as_i64(),
        Some(Value::String(text)) => text.trim().parse().ok(),
        _ => None,
    }
}

/// The namespace of a session the hub knows (read once per session), or
/// `None` when there is no such session.
async fn session_namespace(
    store: &berry_store::Store,
    cache: &mut HashMap<String, Option<String>>,
    session_id: &str,
) -> Result<Option<String>, ImportError> {
    if let Some(namespace) = cache.get(session_id) {
        return Ok(namespace.clone());
    }
    let found = sqlx::query("SELECT namespace FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(store.pool())
        .await?
        .map(|row| row.try_get::<String, _>("namespace"))
        .transpose()?;
    cache.insert(session_id.to_string(), found.clone());
    Ok(found)
}

/// Synchronous facade of [`import_legacy_bots_async`] for the CLI.
pub fn import_legacy_bots(
    sqlite_path: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    crate::import::private_runtime("import_legacy_bots", "import_legacy_bots_async")?
        .block_on(import_legacy_bots_async(sqlite_path, mysql_url, dry_run))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn columns_come_out_as_text_or_integers() {
        let record: Map<String, Value> = serde_json::from_value(serde_json::json!({
            "id": "b1",
            "n": 7,
            "s": " 7 ",
            "blank": " ",
            "none": null
        }))
        .unwrap();
        assert_eq!(text(&record, "id").as_deref(), Some("b1"));
        assert_eq!(text(&record, "n").as_deref(), Some("7"));
        assert_eq!(text(&record, "blank"), None);
        assert_eq!(text(&record, "none"), None);
        assert_eq!(integer(&record, "n"), Some(7));
        assert_eq!(integer(&record, "s"), Some(7));
        assert_eq!(integer(&record, "id"), None);
    }
}
