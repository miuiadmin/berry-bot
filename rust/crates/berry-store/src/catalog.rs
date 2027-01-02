//! Model catalog records (E-07): gateways, models and what each machine uses.
//!
//! The hub keeps the whole catalog in memory and writes changed records here
//! whole, one JSON document per row; nothing is queried inside a record. A
//! gateway's key is stored next to its record sealed by the hub
//! (`api_key_enc`): this module only keeps the bytes and never opens them.

use berry_protocol::{ModelCatalogMachine, ModelCatalogModel, ModelCatalogSource};
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::now_ms;
use crate::{Result, Store};

/// One gateway as stored: its record and its sealed key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogSourceRow {
    pub source: ModelCatalogSource,
    /// The gateway's key, sealed by the hub; `None` when the hub holds none.
    pub api_key_enc: Option<Vec<u8>>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One model as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogModelRow {
    pub model: ModelCatalogModel,
    pub created_at: i64,
    pub updated_at: i64,
}

/// What one machine uses for each agent, as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogMachineRow {
    pub machine_id: String,
    pub record: ModelCatalogMachine,
    pub updated_at: i64,
}

/// The catalog's revision, its off switch, and the machines the owner
/// forgot while they were away (not listed until they are back).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogState {
    pub revision: i64,
    pub updated_at: i64,
    pub disabled: bool,
    pub forgotten: Vec<String>,
}

/// Everything the catalog holds, loaded at once.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogData {
    pub state: Option<CatalogState>,
    pub sources: Vec<CatalogSourceRow>,
    pub models: Vec<CatalogModelRow>,
    pub machines: Vec<CatalogMachineRow>,
}

const NAMESPACE: &str = "default";

fn source_from_row(row: &MySqlRow) -> Result<CatalogSourceRow> {
    let raw: String = row.try_get("source_json")?;
    let mut source: ModelCatalogSource = serde_json::from_str(&raw)?;
    let key: Option<Vec<u8>> = row.try_get("api_key_enc")?;
    // Whether the hub holds a key follows from the sealed key alone.
    source.has_key = key.as_ref().is_some_and(|key| !key.is_empty());
    Ok(CatalogSourceRow {
        source,
        api_key_enc: key.filter(|key| !key.is_empty()),
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn model_from_row(row: &MySqlRow) -> Result<CatalogModelRow> {
    let raw: String = row.try_get("model_json")?;
    Ok(CatalogModelRow {
        model: serde_json::from_str(&raw)?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

fn machine_from_row(row: &MySqlRow) -> Result<CatalogMachineRow> {
    let raw: String = row.try_get("record_json")?;
    let record: ModelCatalogMachine = serde_json::from_str(&raw)?;
    let updated_at: i64 = row.try_get("updated_at")?;
    Ok(CatalogMachineRow {
        machine_id: row.try_get("machine_id")?,
        record,
        updated_at,
    })
}

fn state_from_row(row: &MySqlRow) -> Result<CatalogState> {
    let disabled: i8 = row.try_get("disabled")?;
    let forgotten_json: String = row.try_get("forgotten_json")?;
    Ok(CatalogState {
        revision: row.try_get("revision")?,
        updated_at: row.try_get("updated_at")?,
        disabled: disabled != 0,
        forgotten: serde_json::from_str(&forgotten_json).unwrap_or_default(),
    })
}

impl Store {
    /// Load the whole catalog.
    pub async fn load_catalog(&self) -> Result<CatalogData> {
        let state = sqlx::query(
            "SELECT revision, updated_at, disabled, forgotten_json FROM catalog_state WHERE id = 1 AND namespace = ?",
        )
        .bind(NAMESPACE)
        .fetch_optional(&self.pool)
        .await?
        .as_ref()
        .map(state_from_row)
        .transpose()?;
        let sources = sqlx::query(
            "SELECT id, source_json, api_key_enc, created_at, updated_at FROM model_sources \
             WHERE namespace = ? ORDER BY created_at ASC, id ASC",
        )
        .bind(NAMESPACE)
        .fetch_all(&self.pool)
        .await?
        .iter()
        .map(source_from_row)
        .collect::<Result<Vec<_>>>()?;
        let models = sqlx::query(
            "SELECT id, model_json, created_at, updated_at FROM catalog_models \
             WHERE namespace = ? ORDER BY created_at ASC, id ASC",
        )
        .bind(NAMESPACE)
        .fetch_all(&self.pool)
        .await?
        .iter()
        .map(model_from_row)
        .collect::<Result<Vec<_>>>()?;
        let machines = sqlx::query(
            "SELECT machine_id, record_json, updated_at FROM catalog_machines \
             WHERE namespace = ? ORDER BY machine_id ASC",
        )
        .bind(NAMESPACE)
        .fetch_all(&self.pool)
        .await?
        .iter()
        .map(machine_from_row)
        .collect::<Result<Vec<_>>>()?;
        Ok(CatalogData {
            state,
            sources,
            models,
            machines,
        })
    }

    /// The catalog's revision, stamp and off switch as stored; `None` when
    /// nothing was written yet. The hub keeps the catalog in memory and reads
    /// this to tell whether another writer (the importer) wrote since.
    pub async fn catalog_state(&self) -> Result<Option<CatalogState>> {
        sqlx::query(
            "SELECT revision, updated_at, disabled, forgotten_json FROM catalog_state WHERE id = 1 AND namespace = ?",
        )
        .bind(NAMESPACE)
        .fetch_optional(&self.pool)
        .await?
        .as_ref()
        .map(state_from_row)
        .transpose()
    }

    /// The stamp for the next write: past whatever is stored, and never
    /// behind now. Every writer takes it, so a write is always newer than
    /// the one before it, and whoever holds the older stamp sees it.
    pub async fn next_catalog_stamp(&self) -> Result<i64> {
        let stored = self
            .catalog_state()
            .await?
            .map_or(0, |state| state.updated_at.saturating_add(1));
        Ok(stored.max(now_ms()))
    }

    /// Write the catalog's revision and off switch.
    pub async fn save_catalog_state(&self, state: &CatalogState) -> Result<()> {
        sqlx::query(
            "INSERT INTO catalog_state (id, namespace, revision, updated_at, disabled, forgotten_json) \
             VALUES (1, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE \
             revision = VALUES(revision), updated_at = VALUES(updated_at), disabled = VALUES(disabled), \
             forgotten_json = VALUES(forgotten_json)",
        )
        .bind(NAMESPACE)
        .bind(state.revision)
        .bind(state.updated_at)
        .bind(i8::from(state.disabled))
        .bind(serde_json::to_string(&state.forgotten).unwrap_or_else(|_| "[]".into()))
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Insert or replace gateways. A row written without a sealed key keeps
    /// the key that is stored (a record re-read or edited must not drop it).
    pub async fn upsert_catalog_sources(&self, rows: &[CatalogSourceRow]) -> Result<()> {
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        for row in rows {
            let source_json = serde_json::to_string(&row.source)?;
            let created_at = if row.created_at > 0 {
                row.created_at
            } else {
                now
            };
            sqlx::query(
                "INSERT INTO model_sources (id, namespace, source_json, api_key_enc, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE \
                 source_json = VALUES(source_json), \
                 api_key_enc = COALESCE(VALUES(api_key_enc), api_key_enc), \
                 updated_at = VALUES(updated_at)",
            )
            .bind(&row.source.id)
            .bind(NAMESPACE)
            .bind(&source_json)
            .bind(row.api_key_enc.as_deref())
            .bind(created_at)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Set (`Some`) or drop (`None`) a gateway's sealed key.
    pub async fn set_catalog_source_key(&self, id: &str, key: Option<&[u8]>) -> Result<()> {
        sqlx::query(
            "UPDATE model_sources SET api_key_enc = ?, updated_at = ? WHERE id = ? AND namespace = ?",
        )
        .bind(key)
        .bind(now_ms())
        .bind(id)
        .bind(NAMESPACE)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Set sealed keys for several gateways in one transaction (`2.2-W1-04`
    /// key-ring rotation): either every row takes its new ciphertext or none
    /// does.
    pub async fn set_catalog_source_keys(&self, keys: &[(String, Vec<u8>)]) -> Result<()> {
        if keys.is_empty() {
            return Ok(());
        }
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        for (id, key) in keys {
            sqlx::query(
                "UPDATE model_sources SET api_key_enc = ?, updated_at = ? WHERE id = ? AND namespace = ?",
            )
            .bind(key.as_slice())
            .bind(now)
            .bind(id)
            .bind(NAMESPACE)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn delete_catalog_source(&self, id: &str) -> Result<()> {
        sqlx::query("DELETE FROM model_sources WHERE id = ? AND namespace = ?")
            .bind(id)
            .bind(NAMESPACE)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Insert or replace models.
    pub async fn upsert_catalog_models(&self, rows: &[CatalogModelRow]) -> Result<()> {
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        for row in rows {
            let model_json = serde_json::to_string(&row.model)?;
            let created_at = if row.created_at > 0 {
                row.created_at
            } else {
                now
            };
            sqlx::query(
                "INSERT INTO catalog_models (id, namespace, source_id, model_json, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE \
                 source_id = VALUES(source_id), model_json = VALUES(model_json), updated_at = VALUES(updated_at)",
            )
            .bind(&row.model.id)
            .bind(NAMESPACE)
            .bind(&row.model.source_id)
            .bind(&model_json)
            .bind(created_at)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn delete_catalog_model(&self, id: &str) -> Result<()> {
        sqlx::query("DELETE FROM catalog_models WHERE id = ? AND namespace = ?")
            .bind(id)
            .bind(NAMESPACE)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Insert or replace a machine's record.
    pub async fn upsert_catalog_machine(
        &self,
        machine_id: &str,
        record: &ModelCatalogMachine,
    ) -> Result<()> {
        let record_json = serde_json::to_string(record)?;
        sqlx::query(
            "INSERT INTO catalog_machines (machine_id, namespace, record_json, collected_at, updated_at) \
             VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE \
             record_json = VALUES(record_json), collected_at = VALUES(collected_at), updated_at = VALUES(updated_at)",
        )
        .bind(machine_id)
        .bind(NAMESPACE)
        .bind(&record_json)
        .bind(record.collected_at)
        .bind(now_ms())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub async fn delete_catalog_machine(&self, machine_id: &str) -> Result<()> {
        sqlx::query("DELETE FROM catalog_machines WHERE machine_id = ? AND namespace = ?")
            .bind(machine_id)
            .bind(NAMESPACE)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    /// Switch the catalog off: empty it and remember that it was switched off,
    /// so a restarting runner does not bring it back by itself.
    pub async fn clear_catalog(&self, state: &CatalogState) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        for table in ["model_sources", "catalog_models", "catalog_machines"] {
            let sql = format!("DELETE FROM {table} WHERE namespace = ?");
            sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(NAMESPACE)
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query(
            "INSERT INTO catalog_state (id, namespace, revision, updated_at, disabled, forgotten_json) \
             VALUES (1, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE \
             revision = VALUES(revision), updated_at = VALUES(updated_at), disabled = VALUES(disabled), \
             forgotten_json = VALUES(forgotten_json)",
        )
        .bind(NAMESPACE)
        .bind(state.revision)
        .bind(state.updated_at)
        .bind(i8::from(state.disabled))
        .bind(serde_json::to_string(&state.forgotten).unwrap_or_else(|_| "[]".into()))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
}
