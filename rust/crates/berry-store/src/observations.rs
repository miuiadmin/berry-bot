//! Hub-side activity / observation stream (`observations`, G-15).
//!
//! Observations are lightweight audit/activity rows recorded by the hub when
//! something notable happens (session created, turn started/ended, machine
//! online/offline, file uploaded). Listing is newest-first with keyset
//! pagination on the auto-increment `seq` and optional filters.

use serde_json::Value;
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::store::{gen_id, now_ms};
use crate::{Result, Store};

/// One persisted observation row.
#[derive(Debug, Clone, PartialEq)]
pub struct ObservationRow {
    pub seq: i64,
    pub id: String,
    pub namespace: String,
    pub session_id: Option<String>,
    pub machine_id: Option<String>,
    pub kind: String,
    pub summary: Option<String>,
    pub payload: Option<Value>,
    pub created_at: i64,
}

/// Input for [`Store::insert_observation`].
#[derive(Debug, Clone)]
pub struct NewObservation {
    pub namespace: String,
    pub session_id: Option<String>,
    pub machine_id: Option<String>,
    pub kind: String,
    pub summary: Option<String>,
    pub payload: Option<Value>,
}

/// Filter for [`Store::list_observations`]. All fields optional except limit.
#[derive(Debug, Clone, Default)]
pub struct ObservationFilter {
    pub namespace: Option<String>,
    pub session_id: Option<String>,
    pub machine_id: Option<String>,
    pub kind: Option<String>,
    /// Only rows with `created_at > since` (epoch ms).
    pub since: Option<i64>,
    /// Only rows with `seq < before_seq` (exclusive cursor).
    pub before_seq: Option<i64>,
    pub limit: i64,
}

const OBS_COLUMNS: &str =
    "seq, id, namespace, session_id, machine_id, kind, summary, payload, created_at";

fn row_to_obs(row: &MySqlRow) -> Result<ObservationRow> {
    let raw: Option<String> = row.try_get("payload")?;
    let payload = match raw {
        Some(raw) if !raw.trim().is_empty() => Some(serde_json::from_str(&raw)?),
        _ => None,
    };
    Ok(ObservationRow {
        seq: row.try_get("seq")?,
        id: row.try_get("id")?,
        namespace: row.try_get("namespace")?,
        session_id: row.try_get("session_id")?,
        machine_id: row.try_get("machine_id")?,
        kind: row.try_get("kind")?,
        summary: row.try_get("summary")?,
        payload,
        created_at: row.try_get("created_at")?,
    })
}

/// Dynamic bind values for hand-built WHERE clauses (no SQL interpolation).
enum BindVal {
    Str(String),
    Int(i64),
}

impl Store {
    /// Insert one observation and return the stored row (with `seq`).
    pub async fn insert_observation(&self, new: NewObservation) -> Result<ObservationRow> {
        let id = gen_id("obs");
        let now = now_ms();
        let payload_json = match &new.payload {
            Some(v) => Some(serde_json::to_string(v)?),
            None => None,
        };
        let res = sqlx::query(
            "INSERT INTO observations (id, namespace, session_id, machine_id, kind, summary, payload, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&new.namespace)
        .bind(&new.session_id)
        .bind(&new.machine_id)
        .bind(&new.kind)
        .bind(&new.summary)
        .bind(&payload_json)
        .bind(now)
        .execute(&self.pool)
        .await?;
        let seq = res.last_insert_id() as i64;
        Ok(ObservationRow {
            seq,
            id,
            namespace: new.namespace,
            session_id: new.session_id,
            machine_id: new.machine_id,
            kind: new.kind,
            summary: new.summary,
            payload: new.payload,
            created_at: now,
        })
    }

    /// List observations newest-first (`seq DESC`), applying every non-None
    /// filter. `limit` is clamped to `1..=201` (the hub asks for `limit + 1`
    /// to detect whether another page exists).
    pub async fn list_observations(
        &self,
        filter: &ObservationFilter,
    ) -> Result<Vec<ObservationRow>> {
        let limit = filter.limit.clamp(1, 201);
        let mut sql = format!("SELECT {OBS_COLUMNS} FROM observations WHERE 1=1");
        let mut binds: Vec<BindVal> = Vec::new();
        if let Some(ns) = &filter.namespace {
            sql.push_str(" AND namespace = ?");
            binds.push(BindVal::Str(ns.clone()));
        }
        if let Some(session_id) = &filter.session_id {
            sql.push_str(" AND session_id = ?");
            binds.push(BindVal::Str(session_id.clone()));
        }
        if let Some(machine_id) = &filter.machine_id {
            sql.push_str(" AND machine_id = ?");
            binds.push(BindVal::Str(machine_id.clone()));
        }
        if let Some(kind) = &filter.kind {
            sql.push_str(" AND kind = ?");
            binds.push(BindVal::Str(kind.clone()));
        }
        if let Some(since) = filter.since {
            sql.push_str(" AND created_at > ?");
            binds.push(BindVal::Int(since));
        }
        if let Some(before) = filter.before_seq {
            sql.push_str(" AND seq < ?");
            binds.push(BindVal::Int(before));
        }
        sql.push_str(" ORDER BY seq DESC LIMIT ?");
        let sql = sqlx::AssertSqlSafe(sql);
        let mut query = sqlx::query(sql);
        for bind in binds {
            query = match bind {
                BindVal::Str(v) => query.bind(v),
                BindVal::Int(v) => query.bind(v),
            };
        }
        query = query.bind(limit);
        let rows = query.fetch_all(&self.pool).await?;
        rows.iter().map(row_to_obs).collect()
    }
}
