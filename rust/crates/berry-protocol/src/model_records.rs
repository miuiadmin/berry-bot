//! Model-transition, agent-status, error-context and rate-limit records
//! (`W5-6`); extracted from `records.rs` to keep production files under the
//! architecture-constitution line ratchet. Re-exported through
//! `berry_protocol::records` and the crate root.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelRefRecord {
    pub model: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub gateway: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelSwitchReasonRecord {
    pub code: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub http_status: Option<i64>,
    #[serde(default)]
    pub native_code: Option<String>,
    #[serde(default)]
    pub trigger_error_id: Option<String>,
    #[serde(default)]
    pub trigger_switch_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ModelTransitionRecord {
    pub switch_id: String,
    pub phase: String,
    #[serde(default)]
    pub from: Option<ModelRefRecord>,
    #[serde(default)]
    pub to: Option<ModelRefRecord>,
    #[serde(default)]
    pub previous_known: Option<bool>,
    pub cause: String,
    #[serde(default)]
    pub reason: Option<ModelSwitchReasonRecord>,
    pub trigger: String,
    #[serde(default)]
    pub applies_to: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub restore_to: Option<ModelRefRecord>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusRecord {
    pub status: String,
    pub reason: String,
    #[serde(default)]
    pub expected: Option<bool>,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub exit_code: Option<i64>,
    #[serde(default)]
    pub signal: Option<String>,
    #[serde(default)]
    pub stderr_tail: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub last_event_at: Option<i64>,
    #[serde(default)]
    pub recovery: Option<String>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ErrorContextRecord {
    #[serde(default)]
    pub tokens_used: Option<i64>,
    #[serde(default)]
    pub context_window: Option<i64>,
    #[serde(default)]
    pub max_output_tokens: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitWindow {
    #[serde(default)]
    pub duration_mins: Option<i64>,
    #[serde(default)]
    pub used_percent: Option<f64>,
    #[serde(default)]
    pub resets_at: Option<i64>,
    #[serde(default)]
    pub resets_in_seconds: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitCredits {
    #[serde(default)]
    pub has_credits: Option<bool>,
    #[serde(default)]
    pub unlimited: Option<bool>,
    #[serde(default)]
    pub balance: Option<f64>,
}

/// Typed rate-limit snapshot (`usage.rate_limit`). Unknown provider fields
/// are preserved in `extra` so existing consumers keep working.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "limit_type")]
    pub limit_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub utilization: Option<f64>,
    /// Reset time in epoch milliseconds (normalized from seconds when the
    /// provider reports seconds).
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "resets_at")]
    pub resets_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "account_key"
    )]
    pub account_key: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "overage_status"
    )]
    pub overage_status: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "overage_resets_at"
    )]
    pub overage_resets_at: Option<i64>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "is_using_overage"
    )]
    pub is_using_overage: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "surpassed_threshold"
    )]
    pub surpassed_threshold: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "plan_type")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secondary: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "spend_control_reached"
    )]
    pub spend_control_reached: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// account | model | session
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "limit_name")]
    pub limit_name: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "normal_model_slug"
    )]
    pub normal_model_slug: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "individual_limit"
    )]
    pub individual_limit: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "rate_limit_reached_type"
    )]
    pub rate_limit_reached_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "at_limit")]
    pub at_limit: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "retry_after_ms"
    )]
    pub retry_after_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none", alias = "window_key")]
    pub window_key: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "primary_window"
    )]
    pub primary_window: Option<RateLimitWindow>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "secondary_window"
    )]
    pub secondary_window: Option<RateLimitWindow>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "credits_typed"
    )]
    pub credits_typed: Option<RateLimitCredits>,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl RateLimitRecord {
    /// Read a provider's rate-limit snapshot as this record. A payload that
    /// does not fit the typed fields is kept as it came, in `extra`, so no
    /// field the provider sent is lost on the way out.
    pub fn from_json(value: Value) -> Self {
        match value {
            Value::Object(map) => match serde_json::from_value(Value::Object(map.clone())) {
                Ok(record) => record,
                Err(_) => RateLimitRecord {
                    extra: map,
                    ..Default::default()
                },
            },
            Value::Null => RateLimitRecord::default(),
            other => {
                let mut extra = serde_json::Map::new();
                extra.insert("value".to_string(), other);
                RateLimitRecord {
                    extra,
                    ..Default::default()
                }
            }
        }
    }
}
