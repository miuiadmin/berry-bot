//! Builds of the runner the hub hands to its machines: put on the hub once,
//! listed by platform, sent to a machine by the hub (`runner.upgrade`).

use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::{gen_id, now_ms};
use crate::{Result, Store, StoreError};

const BUILD_COLUMNS: &str = "id, platform, version, sha256, size, package_format, package_sha256, package_size, ota_manifest, created_at";

/// One build of the runner, for one platform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerBuildRow {
    pub id: String,
    /// `darwin-arm64`, `linux-x64`, …: the platform the executable runs on.
    pub platform: String,
    /// What the one who put it here called it (the commit it was built from).
    pub version: String,
    /// The executable's SHA-256, hex: what a machine checks what it got against.
    pub sha256: String,
    pub size: i64,
    /// `tar.zst` for a signed dual-binary package; `None` for a raw executable.
    pub package_format: Option<String>,
    /// The package archive's SHA-256 when `package_format` is set.
    pub package_sha256: Option<String>,
    pub package_size: Option<i64>,
    /// Raw signed JSON envelope served as `X-Berry-Ota-Manifest`.
    pub ota_manifest: Option<String>,
    pub created_at: i64,
}

/// A build as its caller states it.
#[derive(Debug, Clone, Default)]
pub struct NewRunnerBuild {
    /// The caller's own id for the build; one is generated when `None`.
    pub id: Option<String>,
    pub platform: String,
    pub version: String,
    pub sha256: String,
    pub size: i64,
    pub package_format: Option<String>,
    pub package_sha256: Option<String>,
    pub package_size: Option<i64>,
    pub ota_manifest: Option<String>,
}

fn row_to_build(row: &MySqlRow) -> Result<RunnerBuildRow> {
    Ok(RunnerBuildRow {
        id: row.try_get("id")?,
        platform: row.try_get("platform")?,
        version: row.try_get("version")?,
        sha256: row.try_get("sha256")?,
        size: row.try_get("size")?,
        package_format: row.try_get("package_format")?,
        package_sha256: row.try_get("package_sha256")?,
        package_size: row.try_get("package_size")?,
        ota_manifest: row.try_get("ota_manifest")?,
        created_at: row.try_get("created_at")?,
    })
}

impl Store {
    /// The builds put on the hub, newest first.
    pub async fn list_runner_builds(&self) -> Result<Vec<RunnerBuildRow>> {
        let sql =
            format!("SELECT {BUILD_COLUMNS} FROM runner_builds ORDER BY created_at DESC, id DESC");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(row_to_build).collect()
    }

    pub async fn get_runner_build(&self, id: &str) -> Result<Option<RunnerBuildRow>> {
        let sql = format!("SELECT {BUILD_COLUMNS} FROM runner_builds WHERE id = ?");
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(id)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_build).transpose()
    }

    /// A platform's newest build: the one its machines are brought to.
    pub async fn latest_runner_build(&self, platform: &str) -> Result<Option<RunnerBuildRow>> {
        let sql = format!(
            "SELECT {BUILD_COLUMNS} FROM runner_builds WHERE platform = ? \
             ORDER BY created_at DESC, id DESC LIMIT 1"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(platform)
            .fetch_optional(&self.pool)
            .await?;
        row.as_ref().map(row_to_build).transpose()
    }

    /// Put a build on the hub. The same executable put again under a name is
    /// a build of its own — the newest of a platform is the one machines are
    /// brought to, whatever was put before it.
    pub async fn insert_runner_build(&self, new: &NewRunnerBuild) -> Result<RunnerBuildRow> {
        let id = new
            .id
            .clone()
            .filter(|id| !id.trim().is_empty())
            .unwrap_or_else(|| gen_id("build"));
        let inserted = sqlx::query(
            "INSERT INTO runner_builds (id, platform, version, sha256, size, package_format, \
             package_sha256, package_size, ota_manifest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&new.platform)
        .bind(&new.version)
        .bind(&new.sha256)
        .bind(new.size)
        .bind(&new.package_format)
        .bind(&new.package_sha256)
        .bind(new.package_size)
        .bind(&new.ota_manifest)
        .bind(now_ms())
        .execute(&self.pool)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
                return Err(StoreError::Conflict(format!("build {id} already exists")));
            }
            Err(err) => return Err(err.into()),
        }
        self.get_runner_build(&id)
            .await?
            .ok_or_else(|| StoreError::Conflict("build vanished after insert".into()))
    }

    /// Forget a build. Whether there was one.
    pub async fn delete_runner_build(&self, id: &str) -> Result<bool> {
        let done = sqlx::query("DELETE FROM runner_builds WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(done.rows_affected() > 0)
    }
}
