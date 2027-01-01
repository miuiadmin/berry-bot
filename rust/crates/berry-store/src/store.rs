//! `Store`: connection pool + migration entry + shared helpers.

use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sqlx::ConnectOptions;
use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions};

use crate::Result;

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone)]
pub struct Store {
    pub(crate) pool: MySqlPool,
    /// Dedicated read pool (`BERRY_DB_READ_MAX_CONNECTIONS`, Berry 2.1 `2.1-W0-02`)
    /// isolating heavy read queries (search, `/metrics`, etc.) from live
    /// event-append writes on `pool`. Uses `connect_lazy_with` so idle callers
    /// and tests allocate zero extra connections until read traffic runs.
    pub(crate) read_pool: MySqlPool,
    /// Whether `append_events_in_tx` enqueues direct outbound notices into
    /// `notice_outbox` in the same transaction (W0-01). Off by default for a
    /// bare store; the hub turns it on when `BERRY_NOTICE_PLANNER` is on.
    pub(crate) notice_outbox: Arc<AtomicBool>,
}

impl Store {
    /// Connect to MySQL only (no schema work).
    pub async fn connect(url: &str) -> Result<Self> {
        let max_connections = std::env::var("BERRY_DB_MAX_CONNECTIONS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .unwrap_or(24)
            .clamp(4, 128);
        let read_max_connections = std::env::var("BERRY_DB_READ_MAX_CONNECTIONS")
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .unwrap_or(16)
            .clamp(2, 64);
        let opts = MySqlConnectOptions::from_str(url)?
            .log_slow_statements(tracing::log::LevelFilter::Warn, Duration::from_millis(200));
        let pool = MySqlPoolOptions::new()
            .max_connections(max_connections)
            .acquire_timeout(Duration::from_secs(10))
            .connect_with(opts.clone())
            .await?;
        let read_pool = MySqlPoolOptions::new()
            .min_connections(0)
            .max_connections(read_max_connections)
            .acquire_timeout(Duration::from_secs(10))
            .connect_lazy_with(opts);
        Ok(Self {
            pool,
            read_pool,
            notice_outbox: Arc::new(AtomicBool::new(false)),
        })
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

    /// Dedicated read pool isolating read-heavy queries from live event writes.
    pub fn read_pool(&self) -> &MySqlPool {
        &self.read_pool
    }

    /// Enable/disable same-transaction outbox enqueue for direct outbound
    /// notices. Clones of this `Store` share the switch.
    pub fn set_notice_outbox_enabled(&self, enabled: bool) {
        self.notice_outbox.store(enabled, Ordering::Release);
    }

    pub fn notice_outbox_enabled(&self) -> bool {
        self.notice_outbox.load(Ordering::Acquire)
    }

    pub async fn ping(&self) -> Result<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }

    pub async fn close(&self) {
        self.pool.close().await;
        self.read_pool.close().await;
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
