//! Model gateway governance persistence (Track 3-D): per-call usage on the
//! audit table, daily usage aggregates (budgets and reports), and budget
//! rows.

use berry_protocol::{
    ModelBudgetRow, ModelTokenUsage, ModelUsageDailyRow, UpsertModelBudgetRequest,
};
use sha2::{Digest, Sha256};
use sqlx::Row;
use sqlx::mysql::MySqlRow;

use crate::{Result, Store};

fn canonical_key(
    day: &str,
    namespace: &str,
    session_id: &str,
    agent: &str,
    source_id: &str,
    model: &str,
) -> String {
    let mut hasher = Sha256::new();
    for part in [day, namespace, session_id, agent, source_id, model] {
        hasher.update(part.as_bytes());
        hasher.update([0u8]);
    }
    hex::encode(hasher.finalize())
}

fn budget_from_row(row: &MySqlRow) -> Result<ModelBudgetRow> {
    Ok(ModelBudgetRow {
        id: row.try_get("id")?,
        scope_kind: row.try_get("scope_kind")?,
        scope_id: row.try_get("scope_id")?,
        window_kind: row.try_get("window_kind")?,
        soft_usd_micros: row.try_get("soft_usd_micros")?,
        hard_usd_micros: row.try_get("hard_usd_micros")?,
        enabled: row.try_get::<i8, _>("enabled")? != 0,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

const BUDGET_COLUMNS: &str = "id, scope_kind, scope_id, window_kind, soft_usd_micros, hard_usd_micros, enabled, created_at, updated_at";

impl Store {
    /// Add one completed call's usage to its day aggregate (one atomic upsert).
    #[allow(clippy::too_many_arguments)]
    pub async fn record_model_usage(
        &self,
        day: &str,
        namespace: &str,
        session_id: &str,
        agent: &str,
        source_id: &str,
        model: &str,
        usage: &ModelTokenUsage,
        cost_usd_micros: i64,
        now: i64,
    ) -> Result<()> {
        let key = canonical_key(day, namespace, session_id, agent, source_id, model);
        sqlx::query(
            "INSERT INTO model_usage_daily \
               (usage_key, day, namespace, session_id, agent, source_id, model, calls, \
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, \
                cost_usd_micros, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE \
               calls = calls + 1, \
               input_tokens = input_tokens + VALUES(input_tokens), \
               output_tokens = output_tokens + VALUES(output_tokens), \
               cache_read_tokens = cache_read_tokens + VALUES(cache_read_tokens), \
               cache_write_tokens = cache_write_tokens + VALUES(cache_write_tokens), \
               reasoning_tokens = reasoning_tokens + VALUES(reasoning_tokens), \
               cost_usd_micros = cost_usd_micros + VALUES(cost_usd_micros), \
               updated_at = VALUES(updated_at)",
        )
        .bind(&key)
        .bind(day)
        .bind(namespace)
        .bind(session_id)
        .bind(agent)
        .bind(source_id)
        .bind(model)
        .bind(usage.input_tokens)
        .bind(usage.output_tokens)
        .bind(usage.cache_read_tokens)
        .bind(usage.cache_write_tokens)
        .bind(usage.reasoning_tokens)
        .bind(cost_usd_micros)
        .bind(now)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Daily usage rows on or after `day_from` (UTC `YYYY-MM-DD`), newest first.
    pub async fn model_usage_since(&self, day_from: &str) -> Result<Vec<ModelUsageDailyRow>> {
        let rows = sqlx::query(
            "SELECT day, namespace, session_id, agent, source_id, model, calls, \
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, \
                    reasoning_tokens, cost_usd_micros, updated_at \
             FROM model_usage_daily WHERE day >= ? \
             ORDER BY day DESC, source_id, model, session_id LIMIT 10000",
        )
        .bind(day_from)
        .fetch_all(&self.pool)
        .await?;
        rows.iter()
            .map(|row| {
                let session_id: String = row.try_get("session_id")?;
                Ok(ModelUsageDailyRow {
                    day: row.try_get("day")?,
                    namespace: row.try_get("namespace")?,
                    session_id: (!session_id.is_empty()).then_some(session_id),
                    agent: row.try_get("agent")?,
                    source_id: row.try_get("source_id")?,
                    model: row.try_get("model")?,
                    calls: row.try_get("calls")?,
                    input_tokens: row.try_get("input_tokens")?,
                    output_tokens: row.try_get("output_tokens")?,
                    cache_read_tokens: row.try_get("cache_read_tokens")?,
                    cache_write_tokens: row.try_get("cache_write_tokens")?,
                    reasoning_tokens: row.try_get("reasoning_tokens")?,
                    cost_usd_micros: row.try_get("cost_usd_micros")?,
                    updated_at: row.try_get("updated_at")?,
                })
            })
            .collect()
    }

    /// Total cost (micro-USD) of one scope from `day_from` on. `scope_kind`
    /// is one of the five fixed values; any other yields 0 (never raw SQL).
    pub async fn model_usage_cost(
        &self,
        scope_kind: &str,
        scope_id: &str,
        day_from: &str,
    ) -> Result<i64> {
        let sql = match scope_kind {
            "session" => {
                "SELECT CAST(COALESCE(SUM(cost_usd_micros), 0) AS SIGNED) FROM model_usage_daily \
                 WHERE day >= ? AND session_id = ?"
            }
            "namespace" => {
                "SELECT CAST(COALESCE(SUM(cost_usd_micros), 0) AS SIGNED) FROM model_usage_daily \
                 WHERE day >= ? AND namespace = ?"
            }
            "source" => {
                "SELECT CAST(COALESCE(SUM(cost_usd_micros), 0) AS SIGNED) FROM model_usage_daily \
                 WHERE day >= ? AND source_id = ?"
            }
            "model" => {
                "SELECT CAST(COALESCE(SUM(cost_usd_micros), 0) AS SIGNED) FROM model_usage_daily \
                 WHERE day >= ? AND model = ?"
            }
            "agent" => {
                "SELECT CAST(COALESCE(SUM(cost_usd_micros), 0) AS SIGNED) FROM model_usage_daily \
                 WHERE day >= ? AND agent = ?"
            }
            _ => return Ok(0),
        };
        let spent: i64 = sqlx::query_scalar(sql)
            .bind(day_from)
            .bind(scope_id)
            .fetch_one(&self.pool)
            .await?;
        Ok(spent)
    }

    pub async fn list_model_budgets(&self) -> Result<Vec<ModelBudgetRow>> {
        let sql = format!("SELECT {BUDGET_COLUMNS} FROM model_budgets ORDER BY created_at, id");
        let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
            .fetch_all(&self.pool)
            .await?;
        rows.iter().map(budget_from_row).collect()
    }

    /// Upsert a budget by (scope_kind, scope_id, window_kind): update the
    /// caps in place, or insert with `new_id`.
    pub async fn upsert_model_budget(
        &self,
        new_id: &str,
        request: &UpsertModelBudgetRequest,
        now: i64,
    ) -> Result<ModelBudgetRow> {
        let enabled = request.enabled.unwrap_or(true);
        let updated = sqlx::query(
            "UPDATE model_budgets SET soft_usd_micros = ?, hard_usd_micros = ?, enabled = ?, \
             updated_at = ? WHERE scope_kind = ? AND scope_id = ? AND window_kind = ?",
        )
        .bind(request.soft_usd_micros)
        .bind(request.hard_usd_micros)
        .bind(i8::from(enabled))
        .bind(now)
        .bind(&request.scope_kind)
        .bind(&request.scope_id)
        .bind(&request.window_kind)
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            sqlx::query(
                "INSERT INTO model_budgets \
                   (id, scope_kind, scope_id, window_kind, soft_usd_micros, hard_usd_micros, enabled, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(new_id)
            .bind(&request.scope_kind)
            .bind(&request.scope_id)
            .bind(&request.window_kind)
            .bind(request.soft_usd_micros)
            .bind(request.hard_usd_micros)
            .bind(i8::from(enabled))
            .bind(now)
            .bind(now)
            .execute(&self.pool)
            .await?;
        }
        let sql = format!(
            "SELECT {BUDGET_COLUMNS} FROM model_budgets WHERE scope_kind = ? AND scope_id = ? AND window_kind = ?"
        );
        let row = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(&request.scope_kind)
            .bind(&request.scope_id)
            .bind(&request.window_kind)
            .fetch_one(&self.pool)
            .await?;
        budget_from_row(&row)
    }

    pub async fn delete_model_budget(&self, id: &str) -> Result<bool> {
        let result = sqlx::query("DELETE FROM model_budgets WHERE id = ?")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }
}
