//! Track 3-D: model gateway budgets and usage reports. Budgets are control
//! plane rows (authoritative in MySQL); spend comes from the daily aggregate
//! table (`model_usage_daily`), so a budget outlives the 7-day raw audit
//! retention.

use berry_protocol::{
    ModelBudgetRow, ModelUsageDailyRow, ModelUsageResponse, UpsertModelBudgetRequest,
};

use super::{CatalogError, ModelCatalog};
use crate::relay::usage::{utc_day, utc_day_minus, utc_month_start};

const BUDGET_SCOPES: &[&str] = &["session", "namespace", "source", "model", "agent"];
const BUDGET_WINDOWS: &[&str] = &["day", "month"];

/// A hard budget cap that refuses the next call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BudgetExceeded {
    pub budget_id: String,
    pub scope_kind: String,
    pub scope_id: String,
    pub window_kind: String,
    pub spent_usd_micros: i64,
    pub hard_usd_micros: i64,
    pub retry_after_seconds: u64,
}

impl ModelCatalog {
    /// `GET /api/v1/model-catalog/usage?days=N`.
    pub async fn usage_report(&self, days: u32) -> Result<ModelUsageResponse, CatalogError> {
        let days = days.clamp(1, 90);
        let now = super::now_ms();
        let from = utc_day_minus(now, i64::from(days) - 1);
        let rows: Vec<ModelUsageDailyRow> = self.store.model_usage_since(&from).await?;
        Ok(ModelUsageResponse { days, rows })
    }

    pub async fn list_budgets(&self) -> Result<Vec<ModelBudgetRow>, CatalogError> {
        Ok(self.store.list_model_budgets().await?)
    }

    /// `PUT /api/v1/model-catalog/budgets`: upsert by (scope, window).
    pub async fn upsert_budget(
        &self,
        mut request: UpsertModelBudgetRequest,
    ) -> Result<ModelBudgetRow, CatalogError> {
        request.scope_kind = request.scope_kind.trim().to_ascii_lowercase();
        request.window_kind = request.window_kind.trim().to_ascii_lowercase();
        request.scope_id = request.scope_id.trim().to_string();
        if !BUDGET_SCOPES.contains(&request.scope_kind.as_str()) {
            return Err(CatalogError::BadRequest(format!(
                "scopeKind must be one of {}",
                BUDGET_SCOPES.join(", ")
            )));
        }
        if request.scope_id.is_empty() || request.scope_id.chars().count() > 256 {
            return Err(CatalogError::BadRequest(
                "scopeId must be 1-256 characters".into(),
            ));
        }
        if !BUDGET_WINDOWS.contains(&request.window_kind.as_str()) {
            return Err(CatalogError::BadRequest(format!(
                "windowKind must be one of {}",
                BUDGET_WINDOWS.join(", ")
            )));
        }
        for (name, cap) in [
            ("softUsdMicros", request.soft_usd_micros),
            ("hardUsdMicros", request.hard_usd_micros),
        ] {
            if let Some(cap) = cap
                && cap <= 0
            {
                return Err(CatalogError::BadRequest(format!(
                    "{name} must be a positive integer (micro-USD)"
                )));
            }
        }
        if request.soft_usd_micros.is_none() && request.hard_usd_micros.is_none() {
            return Err(CatalogError::BadRequest(
                "give at least one of softUsdMicros or hardUsdMicros".into(),
            ));
        }
        if let (Some(soft), Some(hard)) = (request.soft_usd_micros, request.hard_usd_micros)
            && soft > hard
        {
            return Err(CatalogError::BadRequest(
                "softUsdMicros must not exceed hardUsdMicros".into(),
            ));
        }
        let new_id = super::random_id("bdg_");
        Ok(self
            .store
            .upsert_model_budget(&new_id, &request, super::now_ms())
            .await?)
    }

    pub async fn delete_budget(&self, id: &str) -> Result<bool, CatalogError> {
        Ok(self.store.delete_model_budget(id).await?)
    }

    /// Check every enabled budget matching this call. Returns the first hard
    /// cap already spent (audit-ready), or `None` when the call may proceed.
    /// A soft cap not met before is logged (once per day).
    #[allow(clippy::too_many_arguments)]
    pub async fn check_budgets(
        &self,
        namespace: &str,
        session_id: &str,
        agent: &str,
        source_id: &str,
        model: &str,
        now: i64,
    ) -> Result<Option<BudgetExceeded>, CatalogError> {
        let budgets = self.store.list_model_budgets().await?;
        if budgets.is_empty() {
            return Ok(None);
        }
        let today = utc_day(now);
        let month = utc_month_start(now);
        for budget in budgets.into_iter().filter(|budget| budget.enabled) {
            let matches = match budget.scope_kind.as_str() {
                "session" => budget.scope_id == session_id,
                "namespace" => budget.scope_id == namespace,
                "source" => budget.scope_id == source_id,
                "model" => budget.scope_id == model,
                "agent" => budget.scope_id == agent,
                _ => false,
            };
            if !matches {
                continue;
            }
            let from_day = if budget.window_kind == "month" {
                month.as_str()
            } else {
                today.as_str()
            };
            let spent = self
                .store
                .model_usage_cost(&budget.scope_kind, &budget.scope_id, from_day)
                .await?;
            if let Some(hard) = budget.hard_usd_micros
                && spent >= hard
            {
                let retry_after_seconds = if budget.window_kind == "month" {
                    crate::relay::usage::seconds_until_next_utc_month(now)
                } else {
                    crate::relay::usage::seconds_until_next_utc_day(now)
                };
                return Ok(Some(BudgetExceeded {
                    budget_id: budget.id,
                    scope_kind: budget.scope_kind,
                    scope_id: budget.scope_id,
                    window_kind: budget.window_kind,
                    spent_usd_micros: spent,
                    hard_usd_micros: hard,
                    retry_after_seconds,
                }));
            }
            if let Some(soft) = budget.soft_usd_micros
                && spent >= soft
            {
                let key = format!("{}:{}", budget.id, today);
                let mut alerted = self.soft_alerted.lock().await;
                if alerted.insert(key) {
                    tracing::warn!(
                        budget_id = %budget.id,
                        scope_kind = %budget.scope_kind,
                        scope_id = %budget.scope_id,
                        window = %budget.window_kind,
                        spent_usd_micros = spent,
                        soft_usd_micros = soft,
                        "model budget soft cap reached"
                    );
                }
            }
        }
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn scope_and_window_lists_are_the_five_known_budget_kinds() {
        assert_eq!(BUDGET_SCOPES.len(), 5);
        assert_eq!(BUDGET_WINDOWS, &["day", "month"]);
        let _: HashSet<&str> = BUDGET_SCOPES.iter().copied().collect();
    }
}
