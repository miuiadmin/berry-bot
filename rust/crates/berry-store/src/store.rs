//! `Store`: connection pool + migration entry + shared helpers.

use std::str::FromStr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sqlx::mysql::{MySqlConnectOptions, MySqlPool, MySqlPoolOptions};
use sqlx::{ConnectOptions, Executor};

use crate::Result;

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Zero-SQL atomic snapshot of a single MySQL connection pool.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSinglePoolSnapshot {
    pub size: u32,
    pub idle: usize,
    pub max: u32,
}

/// Zero-SQL atomic snapshot of both write and read pools.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbPoolSnapshot {
    pub write: DbSinglePoolSnapshot,
    pub read: DbSinglePoolSnapshot,
}

/// Active dual-pool liveness probe result (`Store::ping_pools`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbPoolHealth {
    pub write_ok: bool,
    pub read_ok: bool,
    pub snapshot: DbPoolSnapshot,
}

impl DbPoolHealth {
    pub fn all_ok(&self) -> bool {
        self.write_ok && self.read_ok
    }
}

#[derive(Clone)]
pub struct Store {
    pub(crate) pool: MySqlPool,
    write_max_connections: u32,
    /// Dedicated read pool (`BERRY_DB_READ_MAX_CONNECTIONS`, Berry 2.1 `2.1-W0-02`)
    /// isolating heavy read queries (search, `/metrics`, etc.) from live
    /// event-append writes on `pool`. Uses `connect_lazy_with` so idle callers
    /// and tests allocate zero extra connections until read traffic runs.
    pub(crate) read_pool: MySqlPool,
    read_max_connections: u32,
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
        // Bounded MySQL session contracts (2027-01-01 pool-exhaustion postmortem):
        // cap per-connection wait_timeout / net_*_timeout / max_execution_time so
        // no orphaned or slow query can ever wedge a pool permit for MySQL's
        // default 28,800s (8h) wait_timeout.
        let pool = MySqlPoolOptions::new()
            .max_connections(max_connections)
            .acquire_timeout(Duration::from_secs(10))
            .idle_timeout(Duration::from_secs(300))
            .max_lifetime(Duration::from_secs(1800))
            .test_before_acquire(true)
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    conn.execute(
                        "SET SESSION wait_timeout = 120, net_read_timeout = 15, \
                         net_write_timeout = 15, max_execution_time = 15000",
                    )
                    .await?;
                    Ok(())
                })
            })
            .connect_with(opts.clone())
            .await?;
        let read_pool = MySqlPoolOptions::new()
            .min_connections(0)
            .max_connections(read_max_connections)
            .acquire_timeout(Duration::from_secs(5))
            .idle_timeout(Duration::from_secs(300))
            .max_lifetime(Duration::from_secs(1800))
            .test_before_acquire(true)
            .after_connect(|conn, _meta| {
                Box::pin(async move {
                    conn.execute(
                        "SET SESSION wait_timeout = 60, net_read_timeout = 15, \
                         net_write_timeout = 15, max_execution_time = 8000",
                    )
                    .await?;
                    Ok(())
                })
            })
            .connect_lazy_with(opts);
        Ok(Self {
            pool,
            write_max_connections: max_connections,
            read_pool,
            read_max_connections,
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

    /// Zero-SQL snapshot of write and read pool utilization. Always succeeds
    /// even when both pools are completely wedged.
    pub fn pool_snapshot(&self) -> DbPoolSnapshot {
        DbPoolSnapshot {
            write: DbSinglePoolSnapshot {
                size: self.pool.size(),
                idle: self.pool.num_idle(),
                max: self.write_max_connections,
            },
            read: DbSinglePoolSnapshot {
                size: self.read_pool.size(),
                idle: self.read_pool.num_idle(),
                max: self.read_max_connections,
            },
        }
    }

    /// Active dual-pool liveness probe with a strict hard timeout so `/health`
    /// and the liveness watchdog never hang behind `acquire_timeout` (10s).
    pub async fn ping_pools(&self, timeout: Duration) -> DbPoolHealth {
        let write_pool = self.pool.clone();
        let read_pool = self.read_pool.clone();
        // Run each probe in its own spawned task so a timeout never cancels an
        // in-flight sqlx-mysql stream mid-packet.
        let write_fut = async move {
            let handle =
                tokio::spawn(
                    async move { sqlx::query("SELECT 1").execute(&write_pool).await.is_ok() },
                );
            matches!(tokio::time::timeout(timeout, handle).await, Ok(Ok(true)))
        };
        let read_fut = async move {
            let handle =
                tokio::spawn(
                    async move { sqlx::query("SELECT 1").execute(&read_pool).await.is_ok() },
                );
            matches!(tokio::time::timeout(timeout, handle).await, Ok(Ok(true)))
        };
        let (write_ok, read_ok) = tokio::join!(write_fut, read_fut);
        DbPoolHealth {
            write_ok,
            read_ok,
            snapshot: self.pool_snapshot(),
        }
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
