//! Push device registration repository (`devices`).
//!
//! A device row is uniquely identified by `(platform, sha256(push_token))`;
//! upserts are idempotent on that pair and return the surviving row.

use sha2::{Digest, Sha256};
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::models::DeviceRow;
use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

const DEVICE_COLUMNS: &str =
    "id, user_id, namespace, platform, push_token, push_key, device_id, created_at, updated_at";

/// Lowercase hex SHA-256 of a push token: the stored uniqueness key.
pub fn token_hash(push_token: &str) -> String {
    hex::encode(Sha256::digest(push_token.as_bytes()))
}

fn row_to_device(row: &MySqlRow) -> Result<DeviceRow> {
    Ok(DeviceRow {
        id: row.try_get("id")?,
        user_id: row.try_get("user_id")?,
        namespace: row.try_get("namespace")?,
        platform: row.try_get("platform")?,
        push_token: row.try_get("push_token")?,
        push_key: row.try_get("push_key")?,
        device_id: row.try_get("device_id")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

/// One push-device registration: the ownership + routing metadata the hub
/// stores for a device token.
#[derive(Debug, Clone, Copy, Default)]
pub struct DeviceRegistration<'a> {
    pub user_id: Option<&'a str>,
    pub namespace: Option<&'a str>,
    pub platform: &'a str,
    pub push_token: &'a str,
    pub device_id: Option<&'a str>,
    /// Base64 of the 32-byte E2E push key; `None` keeps the stored one.
    pub push_key: Option<&'a str>,
}

impl Store {
    /// Register (or refresh) a push device by `(platform, token_hash)`.
    ///
    /// Ownership rules (L-07):
    /// - an existing row bound to a user (`user_id = Some(owner)`) is never
    ///   rebound to a different user: a caller with a different `Some(user_id)`
    ///   gets [`StoreError::DeviceOwnedByOther`]; an Admin caller
    ///   (`user_id = None`) refreshes the token/device metadata while the row
    ///   keeps its existing owner;
    /// - an unowned row (`user_id = None`, admin-registered) may be claimed by
    ///   a user (`user_id = Some(owner)`) on re-registration;
    /// - the same owner re-registering updates `push_token`, `device_id` and
    ///   `updated_at` in place and returns the existing row (same `id`).
    pub async fn upsert_device(
        &self,
        user_id: Option<&str>,
        platform: &str,
        push_token: &str,
        device_id: Option<&str>,
    ) -> Result<DeviceRow> {
        self.register_device(DeviceRegistration {
            user_id,
            platform,
            push_token,
            device_id,
            ..DeviceRegistration::default()
        })
        .await
    }

    /// Register (or refresh) a push device with its full metadata: namespace,
    /// E2E push key and ownership. Same ownership rules as [`Self::upsert_device`];
    /// `namespace` and `push_key` are kept when the re-registration omits them.
    pub async fn register_device(&self, reg: DeviceRegistration<'_>) -> Result<DeviceRow> {
        let DeviceRegistration {
            user_id,
            namespace,
            platform,
            push_token,
            device_id,
            push_key,
        } = reg;
        let hash = token_hash(push_token);
        for _ in 0..3 {
            let sql = format!(
                "SELECT {DEVICE_COLUMNS} FROM devices WHERE platform = ? AND token_hash = ?"
            );
            let existing = sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(platform)
                .bind(&hash)
                .fetch_optional(&self.pool)
                .await?;
            if let Some(row) = existing {
                let existing = row_to_device(&row)?;
                if let (Some(owner), Some(new_user)) = (existing.user_id.as_deref(), user_id)
                    && owner != new_user
                {
                    return Err(StoreError::DeviceOwnedByOther(format!(
                        "device {} for platform {platform} is owned by another user",
                        existing.id
                    )));
                }
                let now = now_ms();
                sqlx::query(
                    "UPDATE devices SET user_id = COALESCE(user_id, ?), \
                     namespace = COALESCE(?, namespace), push_token = ?, \
                     push_key = COALESCE(?, push_key), device_id = ?, updated_at = ? \
                     WHERE id = ?",
                )
                .bind(user_id)
                .bind(namespace)
                .bind(push_token)
                .bind(push_key)
                .bind(device_id)
                .bind(now)
                .bind(&existing.id)
                .execute(&self.pool)
                .await?;
                return self
                    .get_device(&existing.id)
                    .await?
                    .ok_or_else(|| StoreError::Conflict("device vanished after update".into()));
            }

            let id = gen_id("dev");
            let now = now_ms();
            let inserted = sqlx::query(
                "INSERT INTO devices (id, user_id, namespace, platform, push_token, token_hash, \
                 push_key, device_id, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(user_id)
            .bind(namespace)
            .bind(platform)
            .bind(push_token)
            .bind(&hash)
            .bind(push_key)
            .bind(device_id)
            .bind(now)
            .bind(now)
            .execute(&self.pool)
            .await;
            match inserted {
                Ok(_) => {
                    return self.get_device(&id).await?.ok_or_else(|| {
                        StoreError::Conflict("device vanished after insert".into())
                    });
                }
                // Concurrent insert of the same (platform, token_hash): loop to
                // re-read the row and apply the ownership check.
                Err(err) => {
                    let duplicate = match &err {
                        sqlx::Error::Database(db) => {
                            db.is_unique_violation() || db.code().as_deref() == Some("1062")
                        }
                        _ => false,
                    };
                    if duplicate {
                        continue;
                    }
                    return Err(err.into());
                }
            }
        }
        Err(StoreError::Conflict(
            "device upsert lost a concurrent race".into(),
        ))
    }

    pub async fn get_device(&self, id: &str) -> Result<Option<DeviceRow>> {
        let sql = format!("SELECT {DEVICE_COLUMNS} FROM devices WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        match row {
            Some(row) => Ok(Some(row_to_device(&row)?)),
            None => Ok(None),
        }
    }

    /// List devices. `None` returns every device (Admin); `Some(user_id)`
    /// returns only that user's devices.
    pub async fn list_devices(&self, user_id: Option<&str>) -> Result<Vec<DeviceRow>> {
        let rows = match user_id {
            Some(user_id) => {
                let sql = format!(
                    "SELECT {DEVICE_COLUMNS} FROM devices WHERE user_id = ? ORDER BY created_at ASC, id ASC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(user_id)
                    .fetch_all(&self.pool)
                    .await?
            }
            None => {
                let sql =
                    format!("SELECT {DEVICE_COLUMNS} FROM devices ORDER BY created_at ASC, id ASC");
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .fetch_all(&self.pool)
                    .await?
            }
        };
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row_to_device(&row)?);
        }
        Ok(out)
    }

    /// Native push devices of one namespace (rows with a push key), ordered
    /// oldest first.
    pub async fn list_native_devices_for_namespace(
        &self,
        namespace: &str,
    ) -> Result<Vec<DeviceRow>> {
        let sql = format!(
            "SELECT {DEVICE_COLUMNS} FROM devices \
             WHERE namespace = ? AND push_key IS NOT NULL \
             ORDER BY created_at ASC, id ASC"
        );
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(namespace)
            .fetch_all(&self.pool)
            .await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(row_to_device(&row)?);
        }
        Ok(out)
    }

    /// Delete a device by id. `None` (Admin) may delete any row;
    /// `Some(user_id)` deletes only when the row belongs to that user.
    /// Returns `true` when a row was removed.
    pub async fn delete_device(&self, id: &str, user_id: Option<&str>) -> Result<bool> {
        let res = match user_id {
            Some(user_id) => {
                sqlx::query("DELETE FROM devices WHERE id = ? AND user_id = ?")
                    .bind(id)
                    .bind(user_id)
                    .execute(&self.pool)
                    .await?
            }
            None => {
                sqlx::query("DELETE FROM devices WHERE id = ?")
                    .bind(id)
                    .execute(&self.pool)
                    .await?
            }
        };
        Ok(res.rows_affected() > 0)
    }
}
