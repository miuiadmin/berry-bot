//! One-time device binding codes (`bind_codes`, G-12).
//!
//! A logged-in user creates a short-lived code; a new device redeems it once
//! to obtain a fresh user `auth_tokens` row. Only the SHA-256 hex of the code
//! is stored (`code_hash`), the plaintext is returned to the creator once.

use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::Result;
use crate::{Store, StoreError};

/// One persisted `bind_codes` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BindCodeRow {
    pub code_hash: String,
    pub namespace: String,
    pub user_id: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub used_at: Option<i64>,
    pub used_by_token_id: Option<String>,
}

/// Outcome of [`Store::redeem_bind_code`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BindRedeemOutcome {
    /// Code was valid: it is now marked used and a new token row exists.
    Redeemed { row: BindCodeRow, token_id: String },
    /// No code with this hash exists.
    NotFound,
    /// Code was already redeemed (single use).
    Used,
    /// Code exists but has expired (`expires_at <= now`).
    Expired,
}

const BIND_COLUMNS: &str =
    "code_hash, namespace, user_id, created_at, expires_at, used_at, used_by_token_id";

fn row_to_bind(row: &MySqlRow) -> Result<BindCodeRow> {
    Ok(BindCodeRow {
        code_hash: row.try_get("code_hash")?,
        namespace: row.try_get("namespace")?,
        user_id: row.try_get("user_id")?,
        created_at: row.try_get("created_at")?,
        expires_at: row.try_get("expires_at")?,
        used_at: row.try_get("used_at")?,
        used_by_token_id: row.try_get("used_by_token_id")?,
    })
}

impl Store {
    /// Persist a new one-time bind code (hashed).
    pub async fn create_bind_code(
        &self,
        code_hash: &str,
        namespace: &str,
        user_id: &str,
        expires_at: i64,
    ) -> Result<BindCodeRow> {
        let now = crate::store::now_ms();
        sqlx::query(
            "INSERT INTO bind_codes (code_hash, namespace, user_id, created_at, expires_at, used_at, used_by_token_id) \
             VALUES (?, ?, ?, ?, ?, NULL, NULL)",
        )
        .bind(code_hash)
        .bind(namespace)
        .bind(user_id)
        .bind(now)
        .bind(expires_at)
        .execute(&self.pool)
        .await
        .map_err(|err| {
            if is_unique_violation(&err) {
                StoreError::Conflict("bind code already exists".to_string())
            } else {
                err.into()
            }
        })?;
        self.get_bind_code(code_hash)
            .await?
            .ok_or_else(|| StoreError::Conflict("bind code vanished after insert".into()))
    }

    /// Look up a bind code by its SHA-256 hex hash.
    pub async fn get_bind_code(&self, code_hash: &str) -> Result<Option<BindCodeRow>> {
        let sql = format!("SELECT {BIND_COLUMNS} FROM bind_codes WHERE code_hash = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(code_hash)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_bind).transpose()
    }

    /// Redeem a bind code atomically: lock the row, validate (exists / unused /
    /// unexpired), mark it used and insert the new `auth_tokens` row in one
    /// transaction. The token hash is stored as-is (`subject_kind="user"`,
    /// `scopes="client"`).
    pub async fn redeem_bind_code(
        &self,
        code_hash: &str,
        now: i64,
        token_hash: &str,
        token_expires_at: Option<i64>,
    ) -> Result<BindRedeemOutcome> {
        let mut tx = self.pool.begin().await?;
        let sql = format!("SELECT {BIND_COLUMNS} FROM bind_codes WHERE code_hash = ? FOR UPDATE");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(code_hash)
            .fetch_optional(&mut *tx)
            .await?;
        let Some(row) = row else {
            return Ok(BindRedeemOutcome::NotFound);
        };
        let row = row_to_bind(&row)?;
        if row.used_at.is_some() {
            return Ok(BindRedeemOutcome::Used);
        }
        if row.expires_at <= now {
            return Ok(BindRedeemOutcome::Expired);
        }
        let token_id = crate::store::gen_id("tok");
        sqlx::query(
            "INSERT INTO auth_tokens (id, subject_kind, subject_id, namespace, token_hash, scopes, expires_at, revoked_at, created_at) \
             VALUES (?, 'user', ?, ?, ?, 'client', ?, NULL, ?)",
        )
        .bind(&token_id)
        .bind(&row.user_id)
        .bind(&row.namespace)
        .bind(token_hash)
        .bind(token_expires_at)
        .bind(now)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE bind_codes SET used_at = ?, used_by_token_id = ? WHERE code_hash = ?")
            .bind(now)
            .bind(&token_id)
            .bind(code_hash)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        let mut redeemed = row;
        redeemed.used_at = Some(now);
        redeemed.used_by_token_id = Some(token_id.clone());
        Ok(BindRedeemOutcome::Redeemed {
            row: redeemed,
            token_id,
        })
    }

    /// Delete expired bind codes (`expires_at <= now`).
    pub async fn prune_expired_bind_codes(&self, now: i64) -> Result<u64> {
        let res = sqlx::query("DELETE FROM bind_codes WHERE expires_at <= ?")
            .bind(now)
            .execute(&self.pool)
            .await?;
        Ok(res.rows_affected())
    }
}

fn is_unique_violation(err: &sqlx::Error) -> bool {
    match err {
        sqlx::Error::Database(db) => {
            db.is_unique_violation() || db.code().as_deref() == Some("1062")
        }
        _ => false,
    }
}
