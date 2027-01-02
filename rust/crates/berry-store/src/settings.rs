//! Hub-wide settings (`hub_settings`) and the admin audit log (`hub_audit`)
//! for the auxiliary routes (G-10 / G-13).
//!
//! Settings are a whitelisted key/value map stored as JSON text; the hub
//! validates keys and value shapes, this module only persists them. Audit
//! rows are append-only and written inside the same transaction as a settings
//! update.

use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::{gen_id, now_ms};
use crate::{Result, Store};

/// One persisted `hub_settings` row.
#[derive(Debug, Clone, PartialEq)]
pub struct HubSettingRow {
    pub key: String,
    pub value: Value,
    pub updated_by: Option<String>,
    pub updated_at: i64,
}

/// One `hub_audit` row.
#[derive(Debug, Clone, PartialEq)]
pub struct HubAuditRow {
    pub id: String,
    pub actor: String,
    pub action: String,
    pub target: String,
    pub detail: Option<Value>,
    pub created_at: i64,
}

fn row_to_setting(row: &MySqlRow) -> Result<HubSettingRow> {
    let raw: String = row.try_get("value_json")?;
    let value = serde_json::from_str(&raw)?;
    Ok(HubSettingRow {
        key: row.try_get("setting_key")?,
        value,
        updated_by: row.try_get("updated_by")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn row_to_audit(row: &MySqlRow) -> Result<HubAuditRow> {
    let raw: Option<String> = row.try_get("detail")?;
    let detail = match raw {
        Some(raw) if !raw.trim().is_empty() => Some(serde_json::from_str(&raw)?),
        _ => None,
    };
    Ok(HubAuditRow {
        id: row.try_get("id")?,
        actor: row.try_get("actor")?,
        action: row.try_get("action")?,
        target: row.try_get("target")?,
        detail,
        created_at: row.try_get("created_at")?,
    })
}

impl Store {
    /// All hub settings ordered by key.
    pub async fn list_hub_settings(&self) -> Result<Vec<HubSettingRow>> {
        let rows = sqlx::query(
            "SELECT setting_key, value_json, updated_by, updated_at FROM hub_settings \
             ORDER BY setting_key ASC",
        )
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(row_to_setting).collect()
    }

    /// One hub setting by key.
    pub async fn get_hub_setting(&self, key: &str) -> Result<Option<HubSettingRow>> {
        let row = sqlx::query(
            "SELECT setting_key, value_json, updated_by, updated_at FROM hub_settings \
             WHERE setting_key = ?",
        )
        .bind(key)
        .fetch_optional(&self.pool)
        .await?;
        row.as_ref().map(row_to_setting).transpose()
    }

    /// Upsert one key under `internal.` — the hub's own bookkeeping that
    /// must outlive a process (a day's count), not a setting an administrator
    /// edits: the settings API lists and validates its own keys and never
    /// this one, so no audit row is written for it.
    pub async fn put_internal_setting(&self, key: &str, value: &Value) -> Result<()> {
        let value_json = serde_json::to_string(value)?;
        sqlx::query(
            "INSERT INTO hub_settings (setting_key, value_json, updated_by, updated_at) \
             VALUES (?, ?, 'hub', ?) \
             ON DUPLICATE KEY UPDATE value_json = VALUES(value_json), \
             updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)",
        )
        .bind(key)
        .bind(&value_json)
        .bind(now_ms())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Upsert `entries` and append an audit row in one transaction. Returns
    /// the stored rows in the order given.
    pub async fn put_hub_settings(
        &self,
        entries: &[(String, Value)],
        actor: &str,
        action: &str,
        target: &str,
        detail: Option<&Value>,
    ) -> Result<Vec<HubSettingRow>> {
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        for (key, value) in entries {
            let value_json = serde_json::to_string(value)?;
            sqlx::query(
                "INSERT INTO hub_settings (setting_key, value_json, updated_by, updated_at) \
                 VALUES (?, ?, ?, ?) \
                 ON DUPLICATE KEY UPDATE value_json = VALUES(value_json), \
                 updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)",
            )
            .bind(key)
            .bind(&value_json)
            .bind(actor)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        insert_audit_tx(&mut tx, actor, action, target, detail, now).await?;
        tx.commit().await?;
        let mut out = Vec::with_capacity(entries.len());
        for (key, _) in entries {
            let row = sqlx::query(
                "SELECT setting_key, value_json, updated_by, updated_at FROM hub_settings \
                 WHERE setting_key = ?",
            )
            .bind(key)
            .fetch_one(&self.pool)
            .await?;
            out.push(row_to_setting(&row)?);
        }
        Ok(out)
    }

    /// Append one audit row (used by routes that mutate without upserting a
    /// setting, e.g. maintenance prune).
    pub async fn append_hub_audit(
        &self,
        actor: &str,
        action: &str,
        target: &str,
        detail: Option<&Value>,
    ) -> Result<HubAuditRow> {
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        let id = insert_audit_tx(&mut tx, actor, action, target, detail, now).await?;
        tx.commit().await?;
        Ok(HubAuditRow {
            id,
            actor: actor.to_string(),
            action: action.to_string(),
            target: target.to_string(),
            detail: detail.cloned(),
            created_at: now,
        })
    }

    /// Newest-first audit rows (limit clamped to 1..=500).
    pub async fn list_hub_audit(&self, limit: i64) -> Result<Vec<HubAuditRow>> {
        let limit = limit.clamp(1, 500);
        let rows = sqlx::query(
            "SELECT id, actor, action, target, detail, created_at FROM hub_audit \
             ORDER BY created_at DESC, id DESC LIMIT ?",
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(row_to_audit).collect()
    }

    /// Newest-first audit rows for one `target` whose `action` starts with
    /// `action_prefix` (used by the file-share audit listing).
    pub async fn list_hub_audit_for_target(
        &self,
        target: &str,
        action_prefix: &str,
        limit: i64,
    ) -> Result<Vec<HubAuditRow>> {
        let limit = limit.clamp(1, 500);
        let pattern = format!("{action_prefix}%");
        let rows = sqlx::query(
            "SELECT id, actor, action, target, detail, created_at FROM hub_audit \
             WHERE target = ? AND action LIKE ? \
             ORDER BY created_at DESC, id DESC LIMIT ?",
        )
        .bind(target)
        .bind(&pattern)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.iter().map(row_to_audit).collect()
    }
}

async fn insert_audit_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::MySql>,
    actor: &str,
    action: &str,
    target: &str,
    detail: Option<&Value>,
    now: i64,
) -> Result<String> {
    let id = gen_id("aud");
    let detail_json = match detail {
        Some(v) => Some(serde_json::to_string(v)?),
        None => None,
    };
    sqlx::query(
        "INSERT INTO hub_audit (id, actor, action, target, detail, created_at) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(actor)
    .bind(action)
    .bind(target)
    .bind(&detail_json)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(id)
}
