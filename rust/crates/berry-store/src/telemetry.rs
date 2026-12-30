//! Client-reported telemetry events (`telemetry_events`, G-14).
//!
//! Ingest is append-only (one row per event); the admin summary aggregates
//! `count/sum/avg/min/max` of `value` grouped by `type` and by `name`, and
//! the recent-events list is newest-first. Rows are pruned by
//! [`Store::prune_old_data`] using `received_at < cutoff`.

use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::{gen_id, now_ms};
use crate::{Result, Store};

/// One persisted `telemetry_events` row.
#[derive(Debug, Clone, PartialEq)]
pub struct TelemetryEventRow {
    pub id: String,
    pub namespace: String,
    pub user_id: Option<String>,
    /// Event kind (wire key `type`), e.g. `"perf"`, `"audit"`.
    pub event_type: String,
    /// Event name within the kind, e.g. `"session_open_ms"`.
    pub name: String,
    pub value: Option<f64>,
    pub ts: i64,
    pub attributes: Option<Value>,
    pub received_at: i64,
}

/// Input for [`Store::insert_telemetry_events`].
#[derive(Debug, Clone)]
pub struct NewTelemetryEvent {
    pub event_type: String,
    pub name: String,
    pub value: Option<f64>,
    pub ts: i64,
    pub attributes: Option<Value>,
}

/// Aggregate bucket for one `type` or one `name`.
#[derive(Debug, Clone, PartialEq)]
pub struct TelemetryBucket {
    pub key: String,
    pub count: i64,
    pub sum: Option<f64>,
    pub avg: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
}

/// Result of [`Store::telemetry_summary`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TelemetrySummary {
    pub total: i64,
    pub by_type: Vec<TelemetryBucket>,
    pub by_name: Vec<TelemetryBucket>,
}

/// Filter for [`Store::list_telemetry_events`].
#[derive(Debug, Clone, Default)]
pub struct TelemetryFilter {
    pub namespace: Option<String>,
    pub event_type: Option<String>,
    pub name: Option<String>,
    /// Inclusive lower bound on `ts`.
    pub from: Option<i64>,
    /// Inclusive upper bound on `ts`.
    pub to: Option<i64>,
    pub limit: i64,
}

enum BindVal {
    Str(String),
    Int(i64),
}

const TELEMETRY_COLUMNS: &str =
    "id, namespace, user_id, event_type, name, value, ts, attributes, received_at";

fn row_to_telemetry(row: &MySqlRow) -> Result<TelemetryEventRow> {
    let raw: Option<String> = row.try_get("attributes")?;
    let attributes = match raw {
        Some(raw) if !raw.trim().is_empty() => Some(serde_json::from_str(&raw)?),
        _ => None,
    };
    Ok(TelemetryEventRow {
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        user_id: row.try_get("user_id")?,
        event_type: row.try_get("event_type")?,
        name: row.try_get("name")?,
        value: row.try_get("value")?,
        ts: row.try_get("ts")?,
        attributes,
        received_at: row.try_get("received_at")?,
    })
}

impl Store {
    /// Insert a batch of telemetry events inside one transaction. Returns the
    /// number of rows inserted. `ts` for events without a timestamp defaults
    /// to `now`.
    pub async fn insert_telemetry_events(
        &self,
        namespace: &str,
        user_id: Option<&str>,
        events: &[NewTelemetryEvent],
    ) -> Result<u64> {
        if events.is_empty() {
            return Ok(0);
        }
        let now = now_ms();
        let mut tx = self.pool.begin().await?;
        for event in events {
            let id = gen_id("tel");
            let attributes_json = match &event.attributes {
                Some(v) => Some(serde_json::to_string(v)?),
                None => None,
            };
            sqlx::query(
                "INSERT INTO telemetry_events \
                 (id, namespace, user_id, event_type, name, value, ts, attributes, received_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(namespace)
            .bind(user_id)
            .bind(&event.event_type)
            .bind(&event.name)
            .bind(event.value)
            .bind(event.ts)
            .bind(&attributes_json)
            .bind(now)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(events.len() as u64)
    }

    /// Aggregate telemetry events by `type` and by `name` (optional namespace
    /// and inclusive `ts` window). Buckets are sorted by key ascending.
    pub async fn telemetry_summary(
        &self,
        namespace: Option<&str>,
        from: Option<i64>,
        to: Option<i64>,
    ) -> Result<TelemetrySummary> {
        let mut base = String::from(" FROM telemetry_events WHERE 1=1");
        let mut binds: Vec<BindVal> = Vec::new();
        if let Some(ns) = namespace {
            base.push_str(" AND namespace = ?");
            binds.push(BindVal::Str(ns.to_string()));
        }
        if let Some(from) = from {
            base.push_str(" AND ts >= ?");
            binds.push(BindVal::Int(from));
        }
        if let Some(to) = to {
            base.push_str(" AND ts <= ?");
            binds.push(BindVal::Int(to));
        }

        let count_sql = format!("SELECT CAST(COUNT(*) AS SIGNED) AS cnt{base}");
        let mut count_query = sqlx::query(sqlx::AssertSqlSafe(count_sql));
        for bind in &binds {
            count_query = match bind {
                BindVal::Str(v) => count_query.bind(v.clone()),
                BindVal::Int(v) => count_query.bind(*v),
            };
        }
        let total_row = count_query.fetch_one(&self.read_pool).await?;
        let total: i64 = total_row.try_get("cnt")?;

        let by_type = self.telemetry_buckets("event_type", &base, &binds).await?;
        let by_name = self.telemetry_buckets("name", &base, &binds).await?;
        Ok(TelemetrySummary {
            total,
            by_type,
            by_name,
        })
    }

    async fn telemetry_buckets(
        &self,
        column: &str,
        base: &str,
        binds: &[BindVal],
    ) -> Result<Vec<TelemetryBucket>> {
        // `column` is always one of the two hard-coded identifiers above.
        let sql = format!(
            "SELECT {column} AS bucket_key, COUNT(*) AS cnt, SUM(value) AS sum_v, \
             AVG(value) AS avg_v, MIN(value) AS min_v, MAX(value) AS max_v{base} \
             GROUP BY {column} ORDER BY {column} ASC"
        );
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        for bind in binds {
            query = match bind {
                BindVal::Str(v) => query.bind(v.clone()),
                BindVal::Int(v) => query.bind(*v),
            };
        }
        let rows = query.fetch_all(&self.read_pool).await?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(TelemetryBucket {
                key: row.try_get("bucket_key")?,
                count: row.try_get("cnt")?,
                sum: row.try_get("sum_v")?,
                avg: row.try_get("avg_v")?,
                min: row.try_get("min_v")?,
                max: row.try_get("max_v")?,
            });
        }
        Ok(out)
    }

    /// List recent telemetry events, newest first (`received_at DESC, id DESC`).
    /// `limit` is clamped to `1..=500`.
    pub async fn list_telemetry_events(
        &self,
        filter: &TelemetryFilter,
    ) -> Result<Vec<TelemetryEventRow>> {
        let limit = filter.limit.clamp(1, 500);
        let mut sql = format!("SELECT {TELEMETRY_COLUMNS} FROM telemetry_events WHERE 1=1");
        let mut binds: Vec<BindVal> = Vec::new();
        if let Some(ns) = &filter.namespace {
            sql.push_str(" AND namespace = ?");
            binds.push(BindVal::Str(ns.clone()));
        }
        if let Some(event_type) = &filter.event_type {
            sql.push_str(" AND event_type = ?");
            binds.push(BindVal::Str(event_type.clone()));
        }
        if let Some(name) = &filter.name {
            sql.push_str(" AND name = ?");
            binds.push(BindVal::Str(name.clone()));
        }
        if let Some(from) = filter.from {
            sql.push_str(" AND ts >= ?");
            binds.push(BindVal::Int(from));
        }
        if let Some(to) = filter.to {
            sql.push_str(" AND ts <= ?");
            binds.push(BindVal::Int(to));
        }
        sql.push_str(" ORDER BY received_at DESC, id DESC LIMIT ?");
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
        for bind in binds {
            query = match bind {
                BindVal::Str(v) => query.bind(v),
                BindVal::Int(v) => query.bind(v),
            };
        }
        query = query.bind(limit);
        let rows = query.fetch_all(&self.read_pool).await?;
        rows.iter().map(row_to_telemetry).collect()
    }
}
