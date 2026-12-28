//! Web Push subscriptions (`push_subscriptions`): the browsers that asked to
//! be woken by this hub.
//!
//! A row is keyed on the hex SHA-256 of the push service's endpoint, as
//! `devices` is on its token's hash: the endpoint is long and differs per
//! service.

use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::devices::token_hash;
use crate::store::now_ms;
use crate::{Result, Store, StoreError};

const SUBSCRIPTION_COLUMNS: &str = "endpoint_hash, endpoint, namespace, user_id, p256dh, auth, created_at, updated_at, last_success_at, failures";

/// One browser's push subscription.
#[derive(Debug, Clone)]
pub struct PushSubscriptionRow {
    pub endpoint_hash: String,
    pub endpoint: String,
    pub namespace: String,
    /// `None` for a subscription made with the admin token.
    pub user_id: Option<String>,
    /// The browser's public key (base64url) the hub encrypts to.
    pub p256dh: String,
    /// The subscription's auth secret (base64url).
    pub auth: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_success_at: Option<i64>,
    pub failures: i32,
}

fn row_to_subscription(row: &MySqlRow) -> Result<PushSubscriptionRow> {
    Ok(PushSubscriptionRow {
        endpoint_hash: row.try_get("endpoint_hash")?,
        endpoint: row.try_get("endpoint")?,
        namespace: row.try_get("namespace")?,
        user_id: row.try_get("user_id")?,
        p256dh: row.try_get("p256dh")?,
        auth: row.try_get("auth")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        last_success_at: row.try_get("last_success_at")?,
        failures: row.try_get("failures")?,
    })
}

impl Store {
    /// Register a subscription, or refresh the keys of one the same endpoint
    /// already has (a browser that re-subscribed).
    pub async fn upsert_push_subscription(
        &self,
        namespace: &str,
        user_id: Option<&str>,
        endpoint: &str,
        p256dh: &str,
        auth: &str,
    ) -> Result<PushSubscriptionRow> {
        let hash = token_hash(endpoint);
        let now = now_ms();
        sqlx::query(
            "INSERT INTO push_subscriptions \
             (endpoint_hash, endpoint, namespace, user_id, p256dh, auth, created_at, updated_at, failures) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) \
             ON DUPLICATE KEY UPDATE \
             endpoint = VALUES(endpoint), user_id = COALESCE(values(user_id), user_id), \
             p256dh = VALUES(p256dh), auth = VALUES(auth), updated_at = VALUES(updated_at), \
             failures = 0",
        )
        .bind(&hash)
        .bind(endpoint)
        .bind(namespace)
        .bind(user_id)
        .bind(p256dh)
        .bind(auth)
        .bind(now)
        .bind(now)
        .execute(&self.pool)
        .await?;
        self.get_push_subscription(&hash)
            .await?
            .ok_or_else(|| StoreError::Conflict("push subscription vanished after upsert".into()))
    }

    pub async fn get_push_subscription(
        &self,
        endpoint_hash: &str,
    ) -> Result<Option<PushSubscriptionRow>> {
        let sql = format!(
            "SELECT {SUBSCRIPTION_COLUMNS} FROM push_subscriptions WHERE endpoint_hash = ?"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(endpoint_hash)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_subscription).transpose()
    }

    /// The subscriptions of a namespace, or of every namespace for `None`.
    pub async fn list_push_subscriptions(
        &self,
        namespace: Option<&str>,
    ) -> Result<Vec<PushSubscriptionRow>> {
        let rows = match namespace {
            Some(namespace) => {
                let sql = format!(
                    "SELECT {SUBSCRIPTION_COLUMNS} FROM push_subscriptions \
                     WHERE namespace = ? ORDER BY created_at ASC, endpoint_hash ASC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .bind(namespace)
                    .fetch_all(&self.pool)
                    .await?
            }
            None => {
                let sql = format!(
                    "SELECT {SUBSCRIPTION_COLUMNS} FROM push_subscriptions \
                     ORDER BY created_at ASC, endpoint_hash ASC"
                );
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .fetch_all(&self.pool)
                    .await?
            }
        };
        rows.iter().map(row_to_subscription).collect()
    }

    /// Forget a subscription by its endpoint. `None` (admin) forgets it
    /// whichever namespace holds it; `Some` only when it is that namespace's.
    /// Whether there was one.
    pub async fn remove_push_subscription(
        &self,
        endpoint: &str,
        namespace: Option<&str>,
    ) -> Result<bool> {
        let hash = token_hash(endpoint);
        let done = match namespace {
            Some(namespace) => {
                sqlx::query(
                    "DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND namespace = ?",
                )
                .bind(&hash)
                .bind(namespace)
                .execute(&self.pool)
                .await?
            }
            None => {
                sqlx::query("DELETE FROM push_subscriptions WHERE endpoint_hash = ?")
                    .bind(&hash)
                    .execute(&self.pool)
                    .await?
            }
        };
        Ok(done.rows_affected() > 0)
    }

    /// The push service took a message for a subscription.
    pub async fn push_subscription_sent(&self, endpoint_hash: &str) -> Result<()> {
        sqlx::query(
            "UPDATE push_subscriptions SET last_success_at = ?, failures = 0 WHERE endpoint_hash = ?",
        )
        .bind(now_ms())
        .bind(endpoint_hash)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// The push service refused a message for a subscription.
    pub async fn push_subscription_failed(&self, endpoint_hash: &str) -> Result<()> {
        sqlx::query(
            "UPDATE push_subscriptions SET failures = failures + 1 WHERE endpoint_hash = ?",
        )
        .bind(endpoint_hash)
        .execute(&self.pool)
        .await?;
        Ok(())
    }
}
