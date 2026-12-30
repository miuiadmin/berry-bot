//! The `usage.round_summary` record a Claude `type:"result"` line yields.
//!
//! Kept out of `parse.rs` (an A3 ratchet file at its cap): the record is the
//! CLI's summary as typed — snake_case keys, the per-model `modelUsage` map
//! the parser built — with the per-result figures the result line reported.

use berry_protocol::UsageRoundSummaryRecord;
use serde_json::{Map, Value};

use super::ClaudeTurnState;

/// Build the round-summary record of one `result` line. `usage` is the
/// line's `usage` object, `model_usage_map` the per-model usage the parser
/// computed for it (the per-result difference, not the session's sums).
#[allow(clippy::too_many_arguments)]
pub(super) fn round_summary_record(
    state: &ClaudeTurnState,
    value: &Value,
    usage: &Value,
    model_usage_map: Map<String, Value>,
    model: Option<&str>,
    cost_usd: Option<f64>,
    duration_api_ms: Option<i64>,
    is_error: bool,
) -> UsageRoundSummaryRecord {
    let int = |key: &str| value.get(key).and_then(Value::as_i64);
    let val = |key: &str| value.get(key).filter(|v| !v.is_null()).cloned();
    UsageRoundSummaryRecord {
        provider: Some("claude".to_string()),
        model: model.map(str::to_string),
        usage: Some(usage.clone()),
        model_usage: Some(Value::Object(model_usage_map)),
        total_cost_usd: cost_usd,
        num_turns: int("num_turns"),
        duration_ms: int("duration_ms"),
        api_duration_ms: duration_api_ms,
        generation_ms: int("generation_ms"),
        generation_output_tokens: int("generation_output_tokens"),
        result_index: int("result_index"),
        terminal_reason: value
            .get("terminal_reason")
            .and_then(Value::as_str)
            .map(str::to_string),
        stop_reason: state
            .message_stop_reason
            .clone()
            .or_else(|| state.stop_reason.clone()),
        is_error: Some(is_error),
        turn_id: Some(state.turn_id.clone()),
        permission_denials: val("permission_denials"),
        subagent_stats: val("subagent_stats"),
        safety_stops: val("safety_stops"),
        ..Default::default()
    }
}
