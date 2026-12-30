//! `Store`: connection pool + migration entry + shared helpers.

use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sqlx::ConnectOptions;
use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions};

use crate::Result;

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
pub struct Store {
    pub(crate) pool: MySqlPool,
}

impl Store {
    /// Connect to MySQL only (no schema work).
    pub async fn connect(url: &str) -> Result<Self> {
        let max_connections = std::env::var("BERRY_DB_MAX_CONNECTIONS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .unwrap_or(24)
            .clamp(4, 128);
        let opts = MySqlConnectOptions::from_str(url)?
            .log_slow_statements(tracing::log::LevelFilter::Warn, Duration::from_millis(200));
        let pool = MySqlPoolOptions::new()
            .max_connections(max_connections)
            .acquire_timeout(Duration::from_secs(10))
            .connect_with(opts)
            .await?;
        Ok(Self { pool })
    }

    /// Connect and run embedded `sqlx::migrate!` migrations.
    pub async fn connect_and_migrate(url: &str) -> Result<Self> {
        let store = Self::connect(url).await?;
        store.migrate().await?;
        Ok(store)
    }

    /// Run the embedded migrations (idempotent).
    ///
    /// A migration the database already has and this build does not know is
    /// left alone (`ignore_missing`). That is the database after a newer build
    /// ran here and was taken back off, and the previous build must be able to
    /// serve again — the hub is replaced several times a day by different
    /// sessions, and on 2026-12-28 a build without migration 20 could not start
    /// for 53 minutes. Migrations therefore only add (tables, nullable columns);
    /// what an older build still reads is never dropped or changed in the same
    /// release. A migration this build knows under a different checksum is
    /// still refused (sqlx `VersionMismatch`).
    pub async fn migrate(&self) -> Result<()> {
        let mut migrator = sqlx::migrate!("./migrations");
        migrator.set_ignore_missing(true);
        migrator.run(&self.pool).await?;
        Ok(())
    }

    pub fn pool(&self) -> &MySqlPool {
        &self.pool
    }

    pub async fn ping(&self) -> Result<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }
}

/// Current wall-clock milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Generate a short unique id with a prefix (e.g. `sess_...`).
pub fn gen_id(prefix: &str) -> String {
    let n = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    format!("{prefix}_{:x}{:x}{:x}", nanos, pid, n)
}
