//! Machine (runner) registry.

use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::models::{MachineRegistration, MachineRow, NewMachine};
use crate::store::now_ms;
use crate::{Result, Store, StoreError};

fn row_to_machine(row: &MySqlRow) -> Result<MachineRow> {
    let caps_raw: Option<String> = row.try_get("capabilities")?;
    let meta_raw: Option<String> = row.try_get("metadata")?;
    Ok(MachineRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        name: row.try_get("name")?,
        runner_version: row.try_get("runner_version")?,
        capabilities: parse_opt_json(caps_raw)?,
        online_state: row.try_get("online_state")?,
        last_seen_at: row.try_get("last_seen_at")?,
        metadata: parse_opt_json(meta_raw)?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn parse_opt_json(raw: Option<String>) -> Result<Option<Value>> {
    match raw {
        Some(s) if !s.is_empty() => Ok(Some(serde_json::from_str(&s)?)),
        _ => Ok(None),
    }
}

const MACHINE_COLUMNS: &str = "id, namespace, name, runner_version, capabilities, online_state, last_seen_at, metadata, created_at, updated_at";

impl Store {
    /// Insert or update a machine by id, as a connecting runner does.
    ///
    /// The connection's version, capabilities and online state replace what
    /// was stored; a name the connection does not carry (`None`) keeps the one
    /// the row already has, so a machine named by an import or by its owner is
    /// not renamed to nothing every time its runner says hello. A name the
    /// owner set ([`Store::set_machine_name`]) is kept over whatever hostname
    /// the connection brings — the hostname is kept beside it
    /// (`metadata.hostname`), so that clearing the owner's name can put it
    /// back.
    pub async fn upsert_machine(&self, new: NewMachine) -> Result<MachineRow> {
        let namespace = new.namespace.unwrap_or_else(|| "default".to_string());
        let now = now_ms();
        let caps = match new.capabilities {
            Some(v) => Some(serde_json::to_string(&v)?),
            None => None,
        };
        let online = if new.online { "online" } else { "offline" };
        sqlx::query(
            "INSERT INTO machines (id, namespace, name, runner_version, capabilities, online_state, last_seen_at, metadata, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?) \
             ON DUPLICATE KEY UPDATE \
               runner_version = COALESCE(VALUES(runner_version), runner_version), \
               capabilities = COALESCE(VALUES(capabilities), capabilities), \
               name = IF(COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.nameLocked')), '') = 'true', \
                         name, COALESCE(VALUES(name), name)), \
               metadata = CASE WHEN VALUES(name) IS NULL THEN metadata \
                               ELSE JSON_SET(IF(JSON_TYPE(metadata) = 'OBJECT', metadata, JSON_OBJECT()), \
                                             '$.hostname', VALUES(name)) END, \
               online_state = VALUES(online_state), \
               last_seen_at = VALUES(last_seen_at), \
               updated_at = VALUES(updated_at)",
        )
        .bind(&new.id)
        .bind(&namespace)
        .bind(&new.name)
        .bind(&new.runner_version)
        .bind(&caps)
        .bind(online)
        .bind(now)
        .bind(now)
        .bind(now)
        .execute(&self.pool)
        .await?;
        self.get_machine(&new.id)
            .await?
            .ok_or_else(|| StoreError::MachineNotFound(new.id.clone()))
    }

    /// Set the name the owner gave a machine, or clear it with `None`.
    ///
    /// A set name is kept over the hostname a runner brings when it connects
    /// again (`metadata.nameLocked`). A cleared name takes the lock with it
    /// and puts the hostname back — the one the runner last said, when the
    /// row knows it, else the name stays until the next connection. Returns
    /// the machine as it is now; `None` when there is no such machine.
    pub async fn set_machine_name(
        &self,
        id: &str,
        name: Option<&str>,
    ) -> Result<Option<MachineRow>> {
        let now = now_ms();
        sqlx::query(
            "UPDATE machines \
             SET name = CASE WHEN ? IS NULL \
                     THEN COALESCE(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.hostname')), name) \
                     ELSE ? END, \
                 metadata = CASE WHEN ? IS NULL \
                     THEN JSON_REMOVE(IF(JSON_TYPE(metadata) = 'OBJECT', metadata, '{}'), '$.nameLocked') \
                     ELSE JSON_SET(IF(JSON_TYPE(metadata) = 'OBJECT', metadata, '{}'), '$.nameLocked', true) END, \
                 updated_at = ? \
             WHERE id = ?",
        )
        .bind(name)
        .bind(name)
        .bind(name)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        self.get_machine(id).await
    }

    /// Register a machine that has no live runner (the machines of an old
    /// installation, carried over by the legacy importer).
    ///
    /// A new row starts `offline` with no last-seen time. An existing row is
    /// left as it is — above all a machine whose runner is connected right now
    /// keeps its online state, version and capabilities — and only gains a
    /// name and a runner version where it had none.
    pub async fn register_machine(&self, reg: MachineRegistration) -> Result<MachineRow> {
        let namespace = reg
            .namespace
            .clone()
            .unwrap_or_else(|| "default".to_string());
        let now = now_ms();
        sqlx::query(
            "INSERT INTO machines (id, namespace, name, runner_version, capabilities, online_state, last_seen_at, metadata, created_at, updated_at) \
             VALUES (?, ?, ?, ?, NULL, 'offline', NULL, NULL, ?, ?) \
             ON DUPLICATE KEY UPDATE \
               name = COALESCE(name, VALUES(name)), \
               runner_version = COALESCE(runner_version, VALUES(runner_version))",
        )
        .bind(&reg.id)
        .bind(&namespace)
        .bind(&reg.name)
        .bind(&reg.runner_version)
        .bind(reg.created_at.filter(|at| *at > 0).unwrap_or(now))
        .bind(now)
        .execute(&self.pool)
        .await?;
        self.get_machine(&reg.id)
            .await?
            .ok_or_else(|| StoreError::MachineNotFound(reg.id.clone()))
    }

    pub async fn get_machine(&self, id: &str) -> Result<Option<MachineRow>> {
        let sql = format!("SELECT {MACHINE_COLUMNS} FROM machines WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_machine(&row)?)),
            None => Ok(None),
        }
    }

    pub async fn list_machines(&self, namespace: Option<&str>) -> Result<Vec<MachineRow>> {
        let rows = match namespace {
            Some(ns) => {
                let sql = format!(
                    "SELECT {MACHINE_COLUMNS} FROM machines WHERE namespace = ? ORDER BY last_seen_at DESC, id ASC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(ns)
                    .fetch_all(&self.pool)
                    .await?
            }
            None => {
                let sql = format!(
                    "SELECT {MACHINE_COLUMNS} FROM machines ORDER BY last_seen_at DESC, id ASC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .fetch_all(&self.pool)
                    .await?
            }
        };
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row_to_machine(&row)?);
        }
        Ok(out)
    }

    pub async fn mark_machine_offline(&self, id: &str) -> Result<()> {
        let now = now_ms();
        sqlx::query("UPDATE machines SET online_state = 'offline', updated_at = ? WHERE id = ?")
            .bind(now)
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Record the active A/B generation a machine's runner announced
    /// (`P12`), kept in `metadata.activeGeneration` so it survives a hub
    /// restart and a draining generation can be validated after reconnect.
    pub async fn set_machine_active_generation(&self, id: &str, generation: u64) -> Result<()> {
        let now = now_ms();
        let generation = i64::try_from(generation).unwrap_or(i64::MAX);
        sqlx::query(
            "UPDATE machines SET metadata = JSON_SET( \
                 CASE WHEN JSON_TYPE(metadata) = 'OBJECT' THEN metadata ELSE JSON_OBJECT() END, \
                 '$.activeGeneration', ?), \
             updated_at = ? WHERE id = ?",
        )
        .bind(generation)
        .bind(now)
        .bind(id)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The active A/B generation persisted for a machine, if any.
    pub async fn machine_active_generation(&self, id: &str) -> Result<Option<u64>> {
        Ok(self
            .get_machine(id)
            .await?
            .and_then(|machine| machine.metadata)
            .and_then(|metadata| metadata.get("activeGeneration").cloned())
            .and_then(|value| value.as_u64()))
    }

    /// Reconcile persisted online state on hub startup (D12): no runner
    /// WebSocket can be connected yet, so any machine previously marked
    /// `online` is reset to `offline` until it sends `runner.hello`.
    pub async fn mark_all_machines_offline(&self) -> Result<u64> {
        let now = now_ms();
        let res = sqlx::query(
            "UPDATE machines SET online_state = 'offline', updated_at = ? \
             WHERE online_state = 'online'",
        )
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }
}
