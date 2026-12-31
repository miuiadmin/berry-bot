//! Usage aggregation over the event log.
//!
//! `usage.updated` events are stored in `session_events` (`payload` is the
//! serialized `BerryEventPayload` JSON: `{"type":"usage.updated","usage":{...}}`).
//! [`Store::aggregate_usage`] folds matching rows into a [`UsageSummary`] on
//! the MySQL side (M-09): totals use `COUNT/SUM/MIN/MAX` over indexed
//! `(event_type, timestamp, session_id)` rows and `by_model` uses
//! `GROUP BY` over the JSON-extracted model name, so no row payloads are
//! shipped to the hub or parsed in Rust. It deliberately does not use the
//! legacy `usage_events` table (unused) — `session_events` is the single
//! source of truth.
//!
//! SQL-side tolerance mirrors the previous Rust row parser:
//! - non-JSON payloads, non-object payloads, `usage` of a non-object/non-null
//!   type, non-string models and non-integer token fields are skipped (same as
//!   a failed `serde_json` deserialization);
//! - a missing or `null` `usage` counts as zeros;
//! - missing / `null` numeric fields count as 0;
//! - `totalTokens` absent or `null` falls back to `inputTokens + outputTokens`
//!   (MySQL `JSON_TYPE` returns `'NULL'` for a JSON null and SQL `NULL` for a
//!   missing path — both are treated as absent);
//! - a missing / blank / `null` model is grouped as `"unknown"`; grouping and
//!   ordering use a binary collation so they match Rust's case-sensitive
//!   `BTreeMap` ordering.

use std::collections::BTreeMap;

use berry_protocol::{ModelUsageSummary, UsageSummaryResponse};
use serde::Serialize;
use sqlx::Row;

use crate::{Result, Store};

/// Filter for [`Store::aggregate_usage`]. All fields are optional and ANDed:
/// `from_ms` / `to_ms` are inclusive bounds on the event `timestamp`
/// (epoch milliseconds).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsageFilter {
    pub session_id: Option<String>,
    pub namespace: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
}

/// Per-day token/request bucket (`HB-P6`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyUsageSummary {
    pub date: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub thought_tokens: i64,
    pub total_tokens: i64,
    pub events: i64,
    pub sessions: i64,
}

/// Per-agent-flavor token/request bucket (`HB-P6`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageSummary {
    pub agent: String,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub thought_tokens: i64,
    pub total_tokens: i64,
    pub events: i64,
    pub sessions: i64,
}

/// Aggregated usage across matching `usage.updated` events.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsageSummary {
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_creation_tokens: i64,
    pub thought_tokens: i64,
    pub total_tokens: i64,
    pub events: i64,
    pub sessions: i64,
    pub first_timestamp: Option<i64>,
    pub last_timestamp: Option<i64>,
    pub by_model: Vec<ModelUsageSummary>,
    pub by_agent: Vec<AgentUsageSummary>,
    pub daily: Vec<DailyUsageSummary>,
}

impl UsageSummary {
    pub fn to_dto(&self) -> UsageSummaryResponse {
        UsageSummaryResponse {
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_creation_tokens: self.cache_creation_tokens,
            thought_tokens: self.thought_tokens,
            total_tokens: self.total_tokens,
            events: self.events,
            first_timestamp: self.first_timestamp,
            last_timestamp: self.last_timestamp,
            by_model: self.by_model.clone(),
        }
    }
}

enum BindValue {
    Str(String),
    Int(i64),
}

/// `JSON_EXTRACT(CAST(e.payload AS JSON), '$.usage.<field>')`.
fn jf(field: &str) -> String {
    format!("JSON_EXTRACT(CAST(e.payload AS JSON), '$.usage.{field}')")
}

/// JSON type guard for a numeric token field: absent (SQL NULL) or JSON null
/// (`'NULL'`) or an integer type are accepted; everything else (strings,
/// objects, floats) is skipped just like a serde deserialization failure.
fn numeric_guard(field: &str) -> String {
    let f = jf(field);
    format!("(JSON_TYPE({f}) IS NULL OR JSON_TYPE({f}) IN ('INTEGER','UNSIGNED INTEGER','NULL'))")
}

/// Numeric token field value, 0 when absent, null or otherwise absent-safe.
fn numeric_value(field: &str) -> String {
    format!("COALESCE(CAST({} AS SIGNED), 0)", jf(field))
}

/// `totalTokens` with `inputTokens + outputTokens` fallback for absent / JSON
/// null values.
fn total_value() -> String {
    let t = jf("totalTokens");
    format!(
        "COALESCE(CASE WHEN JSON_TYPE({t}) IS NULL OR JSON_TYPE({t}) = 'NULL' THEN NULL \
         ELSE CAST({t} AS SIGNED) END, {} + {})",
        numeric_value("inputTokens"),
        numeric_value("outputTokens")
    )
}

/// Model name: trimmed string, blank/null/missing grouped under `unknown`.
/// MySQL's `JSON_UNQUOTE` renders a JSON `null` as the literal string
/// `"null"`, so JSON null is mapped to SQL NULL first.
fn model_value() -> String {
    let m = jf("model");
    format!(
        "COALESCE(NULLIF(TRIM(CASE WHEN JSON_TYPE({m}) = 'NULL' THEN NULL \
         ELSE JSON_UNQUOTE({m}) END), ''), 'unknown')"
    )
}

/// Predicate matching payloads the previous serde-based parser accepted.
fn usage_validity_predicate() -> String {
    let usage = "JSON_EXTRACT(CAST(e.payload AS JSON), '$.usage')".to_string();
    let mut parts = vec![
        "JSON_VALID(e.payload) = 1".to_string(),
        "JSON_TYPE(CAST(e.payload AS JSON)) = 'OBJECT'".to_string(),
        format!("(JSON_TYPE({usage}) IS NULL OR JSON_TYPE({usage}) IN ('OBJECT','NULL'))"),
    ];
    for field in [
        "inputTokens",
        "outputTokens",
        "totalTokens",
        "thoughtTokens",
        "cacheReadTokens",
        "cacheCreationTokens",
    ] {
        parts.push(numeric_guard(field));
    }
    let model = jf("model");
    parts.push(format!(
        "(JSON_TYPE({model}) IS NULL OR JSON_TYPE({model}) IN ('STRING','NULL'))"
    ));
    parts.join(" AND ")
}

fn push_filters(sql: &mut String, binds: &mut Vec<BindValue>, filter: &UsageFilter) {
    if let Some(session_id) = filter.session_id.as_deref() {
        sql.push_str(" AND e.session_id = ?");
        binds.push(BindValue::Str(session_id.to_string()));
    }
    if let Some(namespace) = filter.namespace.as_deref() {
        sql.push_str(" AND s.namespace = ?");
        binds.push(BindValue::Str(namespace.to_string()));
    }
    if let Some(from_ms) = filter.from_ms {
        sql.push_str(" AND e.`timestamp` >= ?");
        binds.push(BindValue::Int(from_ms));
    }
    if let Some(to_ms) = filter.to_ms {
        sql.push_str(" AND e.`timestamp` <= ?");
        binds.push(BindValue::Int(to_ms));
    }
}

/// The accounting contract: `/api/v1/usage` sums what a step or turn
/// consumed. Rows that only report a live reading of the message being
/// streamed (`live`), a context-size reading (`context`), an estimate
/// (`estimate`) or a thread-wide running total (`cumulative`) are readings,
/// not consumption — summing them counts the same tokens again (Claude
/// message deltas + result; Codex thread totals; DSH context updates).
fn accounting_predicate() -> String {
    let basis = jf("basis");
    format!(
        "COALESCE(JSON_UNQUOTE(CASE WHEN JSON_TYPE({basis}) = 'NULL' THEN NULL ELSE {basis} END), '')          NOT IN ('live','context','estimate','cumulative','last_call')"
    )
}

fn from_and_where(filter: &UsageFilter) -> (String, Vec<BindValue>) {
    let mut sql = String::from(" FROM session_events e");
    if filter.namespace.is_some() {
        sql.push_str(" JOIN sessions s ON s.id = e.session_id");
    } else {
        sql.push_str(" LEFT JOIN sessions s ON s.id = e.session_id");
    }
    sql.push_str(" WHERE e.event_type = 'usage.updated' AND ");
    sql.push_str(&usage_validity_predicate());
    sql.push_str(" AND ");
    sql.push_str(&accounting_predicate());
    let mut binds = Vec::new();
    push_filters(&mut sql, &mut binds, filter);
    (sql, binds)
}

/// Bind the collected filter values onto a built query.
macro_rules! bind_usage {
    ($query:expr, $binds:expr) => {{
        let mut query = $query;
        for bind in $binds {
            query = match bind {
                BindValue::Str(value) => query.bind(value.clone()),
                BindValue::Int(value) => query.bind(*value),
            };
        }
        query
    }};
}

impl Store {
    /// Aggregate `usage.updated` events matching `filter` in SQL.
    ///
    /// Rules:
    /// - only `event_type = 'usage.updated'` rows from `session_events` count;
    /// - `total_tokens` = the event's `totalTokens` when present, otherwise
    ///   `inputTokens + outputTokens`; missing cache/thought fields count as 0;
    /// - a missing/blank `model` is grouped under `"unknown"`;
    /// - `first_timestamp` / `last_timestamp` are the min / max event
    ///   timestamps (epoch ms) of the counted events;
    /// - `by_model` is sorted by `model` name ascending (case-sensitive, binary
    ///   order);
    /// - a row whose `payload` is malformed (not a decodable JSON object, or
    ///   whose `usage` shape/field types do not match the schema) is skipped
    ///   without failing the query; an empty match yields all zeros / `None`.
    ///
    /// Both aggregates run inside one read-only-snapshot transaction so the
    /// totals and `by_model` breakdown always agree.
    pub async fn aggregate_usage(&self, filter: &UsageFilter) -> Result<UsageSummary> {
        let (from_where, binds) = from_and_where(filter);

        let mut totals_sql = String::from(
            "SELECT CAST(COUNT(*) AS SIGNED) AS events, \
             CAST(COUNT(DISTINCT e.session_id) AS SIGNED) AS sessions, \
             CAST(COALESCE(SUM(",
        );
        totals_sql.push_str(&numeric_value("inputTokens"));
        totals_sql.push_str("), 0) AS SIGNED) AS input_tokens, CAST(COALESCE(SUM(");
        totals_sql.push_str(&numeric_value("outputTokens"));
        totals_sql.push_str("), 0) AS SIGNED) AS output_tokens, CAST(COALESCE(SUM(");
        totals_sql.push_str(&numeric_value("cacheReadTokens"));
        totals_sql.push_str("), 0) AS SIGNED) AS cache_read_tokens, CAST(COALESCE(SUM(");
        totals_sql.push_str(&numeric_value("cacheCreationTokens"));
        totals_sql.push_str("), 0) AS SIGNED) AS cache_creation_tokens, CAST(COALESCE(SUM(");
        totals_sql.push_str(&numeric_value("thoughtTokens"));
        totals_sql.push_str("), 0) AS SIGNED) AS thought_tokens, CAST(COALESCE(SUM(");
        totals_sql.push_str(&total_value());
        totals_sql.push_str("), 0) AS SIGNED) AS total_tokens, ");
        totals_sql.push_str("MIN(e.`timestamp`) AS first_ts, MAX(e.`timestamp`) AS last_ts");
        totals_sql.push_str(&from_where);

        let model = model_value();
        let mut model_sql = String::from("SELECT MIN(");
        model_sql.push_str(&model);
        model_sql.push_str(") AS model, CAST(COUNT(*) AS SIGNED) AS events, CAST(COALESCE(SUM(");
        model_sql.push_str(&numeric_value("inputTokens"));
        model_sql.push_str("), 0) AS SIGNED) AS input_tokens, CAST(COALESCE(SUM(");
        model_sql.push_str(&numeric_value("outputTokens"));
        model_sql.push_str("), 0) AS SIGNED) AS output_tokens, CAST(COALESCE(SUM(");
        model_sql.push_str(&numeric_value("cacheReadTokens"));
        model_sql.push_str("), 0) AS SIGNED) AS cache_read_tokens, CAST(COALESCE(SUM(");
        model_sql.push_str(&numeric_value("cacheCreationTokens"));
        model_sql.push_str("), 0) AS SIGNED) AS cache_creation_tokens, CAST(COALESCE(SUM(");
        model_sql.push_str(&numeric_value("thoughtTokens"));
        model_sql.push_str("), 0) AS SIGNED) AS thought_tokens, CAST(COALESCE(SUM(");
        model_sql.push_str(&total_value());
        model_sql.push_str("), 0) AS SIGNED) AS total_tokens");
        model_sql.push_str(&from_where);
        // Case-sensitive grouping/ordering matching Rust's BTreeMap<String>.
        model_sql.push_str(" GROUP BY CONVERT(");
        model_sql.push_str(&model);
        model_sql.push_str(" USING utf8mb4) COLLATE utf8mb4_bin ORDER BY CONVERT(");
        model_sql.push_str(&model);
        model_sql.push_str(" USING utf8mb4) COLLATE utf8mb4_bin ASC");

        let mut agent_sql = String::from(
            "SELECT COALESCE(NULLIF(s.agent, ''), 'unknown') AS agent, \
             CAST(COUNT(*) AS SIGNED) AS events, \
             CAST(COUNT(DISTINCT e.session_id) AS SIGNED) AS sessions, \
             CAST(COALESCE(SUM(",
        );
        agent_sql.push_str(&numeric_value("inputTokens"));
        agent_sql.push_str("), 0) AS SIGNED) AS input_tokens, CAST(COALESCE(SUM(");
        agent_sql.push_str(&numeric_value("outputTokens"));
        agent_sql.push_str("), 0) AS SIGNED) AS output_tokens, CAST(COALESCE(SUM(");
        agent_sql.push_str(&numeric_value("cacheReadTokens"));
        agent_sql.push_str("), 0) AS SIGNED) AS cache_read_tokens, CAST(COALESCE(SUM(");
        agent_sql.push_str(&numeric_value("cacheCreationTokens"));
        agent_sql.push_str("), 0) AS SIGNED) AS cache_creation_tokens, CAST(COALESCE(SUM(");
        agent_sql.push_str(&numeric_value("thoughtTokens"));
        agent_sql.push_str("), 0) AS SIGNED) AS thought_tokens, CAST(COALESCE(SUM(");
        agent_sql.push_str(&total_value());
        agent_sql.push_str("), 0) AS SIGNED) AS total_tokens");
        agent_sql.push_str(&from_where);
        agent_sql.push_str(" GROUP BY COALESCE(NULLIF(s.agent, ''), 'unknown') ORDER BY total_tokens DESC, agent ASC");

        let mut daily_sql = String::from(
            "SELECT DATE_FORMAT(FROM_UNIXTIME(e.`timestamp` / 1000), '%Y-%m-%d') AS day, \
             CAST(COUNT(*) AS SIGNED) AS events, \
             CAST(COUNT(DISTINCT e.session_id) AS SIGNED) AS sessions, \
             CAST(COALESCE(SUM(",
        );
        daily_sql.push_str(&numeric_value("inputTokens"));
        daily_sql.push_str("), 0) AS SIGNED) AS input_tokens, CAST(COALESCE(SUM(");
        daily_sql.push_str(&numeric_value("outputTokens"));
        daily_sql.push_str("), 0) AS SIGNED) AS output_tokens, CAST(COALESCE(SUM(");
        daily_sql.push_str(&numeric_value("cacheReadTokens"));
        daily_sql.push_str("), 0) AS SIGNED) AS cache_read_tokens, CAST(COALESCE(SUM(");
        daily_sql.push_str(&numeric_value("cacheCreationTokens"));
        daily_sql.push_str("), 0) AS SIGNED) AS cache_creation_tokens, CAST(COALESCE(SUM(");
        daily_sql.push_str(&numeric_value("thoughtTokens"));
        daily_sql.push_str("), 0) AS SIGNED) AS thought_tokens, CAST(COALESCE(SUM(");
        daily_sql.push_str(&total_value());
        daily_sql.push_str("), 0) AS SIGNED) AS total_tokens");
        daily_sql.push_str(&from_where);
        daily_sql.push_str(
            " GROUP BY DATE_FORMAT(FROM_UNIXTIME(e.`timestamp` / 1000), '%Y-%m-%d') ORDER BY day ASC",
        );

        let mut tx = self.read_pool.begin().await?;

        let totals_rows = bind_usage!(sqlx::query(sqlx::AssertSqlSafe(totals_sql)), &binds)
            .fetch_all(&mut *tx)
            .await?;

        let model_rows = bind_usage!(sqlx::query(sqlx::AssertSqlSafe(model_sql)), &binds)
            .fetch_all(&mut *tx)
            .await?;

        let agent_rows = bind_usage!(sqlx::query(sqlx::AssertSqlSafe(agent_sql)), &binds)
            .fetch_all(&mut *tx)
            .await?;

        let daily_rows = bind_usage!(sqlx::query(sqlx::AssertSqlSafe(daily_sql)), &binds)
            .fetch_all(&mut *tx)
            .await?;

        tx.commit().await?;

        let mut summary = UsageSummary::default();
        if let Some(row) = totals_rows.first() {
            summary.events = row.try_get("events")?;
            summary.sessions = row.try_get("sessions")?;
            summary.input_tokens = row.try_get("input_tokens")?;
            summary.output_tokens = row.try_get("output_tokens")?;
            summary.cache_read_tokens = row.try_get("cache_read_tokens")?;
            summary.cache_creation_tokens = row.try_get("cache_creation_tokens")?;
            summary.thought_tokens = row.try_get("thought_tokens")?;
            summary.total_tokens = row.try_get("total_tokens")?;
            summary.first_timestamp = row.try_get("first_ts")?;
            summary.last_timestamp = row.try_get("last_ts")?;
        }

        let mut by_model: BTreeMap<String, ModelUsageSummary> = BTreeMap::new();
        for row in &model_rows {
            let model: String = row.try_get("model")?;
            by_model.insert(
                model.clone(),
                ModelUsageSummary {
                    model,
                    input_tokens: row.try_get("input_tokens")?,
                    output_tokens: row.try_get("output_tokens")?,
                    cache_read_tokens: row.try_get("cache_read_tokens")?,
                    cache_creation_tokens: row.try_get("cache_creation_tokens")?,
                    thought_tokens: row.try_get("thought_tokens")?,
                    total_tokens: row.try_get("total_tokens")?,
                    events: row.try_get("events")?,
                },
            );
        }
        summary.by_model = by_model.into_values().collect();
        for row in &agent_rows {
            summary.by_agent.push(AgentUsageSummary {
                agent: row.try_get("agent")?,
                input_tokens: row.try_get("input_tokens")?,
                output_tokens: row.try_get("output_tokens")?,
                cache_read_tokens: row.try_get("cache_read_tokens")?,
                cache_creation_tokens: row.try_get("cache_creation_tokens")?,
                thought_tokens: row.try_get("thought_tokens")?,
                total_tokens: row.try_get("total_tokens")?,
                events: row.try_get("events")?,
                sessions: row.try_get("sessions")?,
            });
        }
        for row in &daily_rows {
            summary.daily.push(DailyUsageSummary {
                date: row.try_get("day")?,
                input_tokens: row.try_get("input_tokens")?,
                output_tokens: row.try_get("output_tokens")?,
                cache_read_tokens: row.try_get("cache_read_tokens")?,
                cache_creation_tokens: row.try_get("cache_creation_tokens")?,
                thought_tokens: row.try_get("thought_tokens")?,
                total_tokens: row.try_get("total_tokens")?,
                events: row.try_get("events")?,
                sessions: row.try_get("sessions")?,
            });
        }
        Ok(summary)
    }
}
