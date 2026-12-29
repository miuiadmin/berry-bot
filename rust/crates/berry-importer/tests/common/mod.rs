//! Test helpers: each test gets its own temporary MySQL database.
//! Copied from the `berry-store` test helper pattern (not shared, so the two
//! crates' test suites stay independent).

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use berry_store::Store;
use sqlx::mysql::MySqlPoolOptions;

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// Base URL from env, e.g. `mysql://root:root@127.0.0.1:33307/berry_test`.
///
/// With `BERRY_TEST_REQUIRE_DB=1` (what `rust/scripts/check.sh` sets) a missing
/// DSN panics instead of returning `None`, so a run cannot go green with every
/// MySQL-backed test silently skipped.
pub fn base_url() -> Option<String> {
    let value = std::env::var("BERRY_TEST_MYSQL_URL")
        .ok()
        .filter(|v| !v.trim().is_empty());
    if value.is_none() && db_required() {
        panic!(
            "BERRY_TEST_REQUIRE_DB=1 but BERRY_TEST_MYSQL_URL is unset: \
             MySQL integration tests must not silently skip"
        );
    }
    value
}

fn db_required() -> bool {
    matches!(
        std::env::var("BERRY_TEST_REQUIRE_DB").ok().as_deref(),
        Some("1" | "true" | "TRUE" | "yes" | "YES")
    )
}

/// Strip the database path and keep the trailing slash: `mysql://u:p@h:3307/`.
fn admin_url(base: &str) -> String {
    let scheme_end = base.find("://").map(|i| i + 3).unwrap_or(0);
    match base[scheme_end..].find('/') {
        Some(rel) => base[..scheme_end + rel + 1].to_string(),
        None => format!("{base}/"),
    }
}

fn nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

pub struct TempDb {
    pub url: String,
    pub store: Store,
    admin: String,
    name: String,
    /// Set once the database has been dropped (by `cleanup` or `Drop`).
    cleaned: bool,
}

impl TempDb {
    /// Create a fresh database + migrated store. Returns `None` when
    /// `BERRY_TEST_MYSQL_URL` is unset (tests then skip).
    pub async fn new() -> Option<Self> {
        let base = base_url()?;
        let admin = admin_url(&base);
        let name = format!(
            "berry_importer_test_{:x}_{:x}_{:x}",
            nanos(),
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let pool = MySqlPoolOptions::new()
            .max_connections(1)
            .connect(&admin)
            .await
            .expect("connect admin mysql url");
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "CREATE DATABASE `{name}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
        )))
        .execute(&pool)
        .await
        .expect("create temp database");
        pool.close().await;

        let url = format!("{admin}{name}");
        let store = Store::connect_and_migrate(&url)
            .await
            .expect("connect and migrate temp database");
        Some(Self {
            url,
            store,
            admin,
            name,
            cleaned: false,
        })
    }

    pub async fn cleanup(mut self) {
        self.store.close().await;
        if let Ok(pool) = MySqlPoolOptions::new()
            .max_connections(1)
            .connect(&self.admin)
            .await
        {
            let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
                "DROP DATABASE IF EXISTS `{}`",
                self.name
            )))
            .execute(&pool)
            .await;
            pool.close().await;
        }
        self.cleaned = true;
    }
}

/// A test that is dropped without calling `cleanup` still takes its database
/// with it. Drop cannot await: one short thread with its own runtime closes
/// the pool and drops the database, so a failed or forgetful test cannot grow
/// the local MySQL forever.
impl Drop for TempDb {
    fn drop(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        let admin = std::mem::take(&mut self.admin);
        let name = std::mem::take(&mut self.name);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let _ = std::thread::Builder::new()
            .name("tempdb-drop".into())
            .spawn(move || {
                if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    rt.block_on(async move {
                        if let Ok(pool) = MySqlPoolOptions::new()
                            .max_connections(1)
                            .connect(&admin)
                            .await
                        {
                            let _ = sqlx::query(sqlx::AssertSqlSafe(format!(
                                "DROP DATABASE IF EXISTS `{name}`"
                            )))
                            .execute(&pool)
                            .await;
                            pool.close().await;
                        }
                    });
                }
                let _ = done_tx.send(());
            });
        // Never let a wedged database hold the end of a test for long.
        let _ = done_rx.recv_timeout(std::time::Duration::from_secs(3));
    }
}
