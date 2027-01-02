//! Per-machine runner credentials (`2.2-W0-02`): SHA-256 hashes bound to
//! `(machine_id, namespace)` so one machine can be revoked without rotating
//! every runner's shared token.

use sqlx::Row;

use crate::store::{gen_id, now_ms};
use crate::{Result, Store};

/// One stored per-machine credential (never contains the plaintext token).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineTokenRow {
    pub id: String,
    pub namespace: String,
    pub machine_id: String,
    pub token_hash: String,
    pub created_at: i64,
    pub revoked_at: Option<i64>,
}

fn row_to_machine_token(row: &sqlx::mysql::MySqlRow) -> Result<MachineTokenRow> {
    Ok(MachineTokenRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        machine_id: row.try_get("machine_id")?,
        token_hash: row.try_get("token_hash")?,
        created_at: row.try_get("created_at")?,
        revoked_at: row.try_get("revoked_at")?,
    })
}

const COLUMNS: &str = "id, namespace, machine_id, token_hash, created_at, revoked_at";

impl Store {
    /// Insert a new per-machine credential; caller provides the hashed token.
    pub async fn create_machine_token(
        &self,
        namespace: &str,
        machine_id: &str,
        token_hash: &str,
    ) -> Result<MachineTokenRow> {
        let id = gen_id("mtk");
        let now = now_ms();
        sqlx::query(
            "INSERT INTO machine_tokens (id, namespace, machine_id, token_hash, created_at, revoked_at) \
             VALUES (?, ?, ?, ?, ?, NULL)",
        )
        .bind(&id)
        .bind(namespace)
        .bind(machine_id)
        .bind(token_hash)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(MachineTokenRow {
            id,
            namespace: namespace.to_string(),
            machine_id: machine_id.to_string(),
            token_hash: token_hash.to_string(),
            created_at: now,
            revoked_at: None,
        })
    }

    /// Look up an unrevoked per-machine credential by its token hash.
    pub async fn find_valid_machine_token(
        &self,
        token_hash: &str,
    ) -> Result<Option<MachineTokenRow>> {
        let sql = format!(
            "SELECT {COLUMNS} FROM machine_tokens WHERE token_hash = ? AND revoked_at IS NULL"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(token_hash)
            .fetch_optional(&self.read_pool)
            .await?;
        row.as_ref().map(row_to_machine_token).transpose()
    }

    /// Revoke every active credential of a machine; returns rows affected.
    pub async fn revoke_machine_tokens(&self, machine_id: &str) -> Result<u64> {
        let res = sqlx::query(
            "UPDATE machine_tokens SET revoked_at = ? WHERE machine_id = ? AND revoked_at IS NULL",
        )
        .bind(now_ms())
        .bind(machine_id)
        .execute(&self.pool)
        .await?;
        Ok(res.rows_affected())
    }
}
