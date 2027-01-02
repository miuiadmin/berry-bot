//! `ComposerCapabilityModel` (W1-07 ③): agent / model / effort / permission
//! mode / interaction mode linkage and the context-window budget, derived
//! from the shared agent-flavor registry (`berry_protocol::flavors`),
//! `SessionView` config/mode/usage and an optional model catalog.
//!
//! Rust emits neutral values, `code` + `params` and numeric budgets; the
//! locale dictionary stays in the shells (red line: no i18n in Rust).

use std::collections::BTreeMap;

use berry_protocol::flavors::{AgentCapabilities, FLAVORS, flavor_spec};
use berry_protocol::modes::DEFAULT_PERMISSION_MODES;
use berry_protocol::{ModelInfo, SessionConfigRecord, UsageRecord};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{is_empty_vec, is_false};
use crate::state::SessionModeInfo;
use crate::view::SessionView;

/// Canonical ascending reasoning-effort intensity (mirrors the hub picker).
pub fn effort_intensity_rank(value: &str) -> i32 {
    match value.trim().to_ascii_lowercase().as_str() {
        "default" | "auto" | "" => -1,
        "off" | "none" | "disabled" => 0,
        "minimal" | "min" => 1,
        "low" => 2,
        "medium" | "med" | "normal" => 3,
        "high" => 4,
        "xhigh" | "extra_high" | "extra-high" => 5,
        "max" | "maximum" => 6,
        "ultra" => 7,
        _ => 100,
    }
}

/// Sort effort options by ascending intensity, then case-insensitive value.
pub fn sort_effort_options(options: &mut [String]) {
    options.sort_by(|a, b| {
        effort_intensity_rank(a)
            .cmp(&effort_intensity_rank(b))
            .then_with(|| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
    });
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerControlOption {
    pub value: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

impl ComposerControlOption {
    fn simple(value: impl Into<String>) -> Self {
        let value = value.into();
        Self {
            label: value.clone(),
            value,
            description: None,
            disabled: false,
            reason_code: None,
            meta: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerControl {
    pub id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disabled_reason: Option<String>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub linked_to: Vec<String>,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub options: Vec<ComposerControlOption>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextWindowBudget {
    pub used_tokens: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    /// `ok` | `warning` | `critical` | `unknown`
    pub severity: String,
    pub label_code: String,
    pub label_params: Value,
    pub compact_suggested: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ComposerCapabilityModel {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_wire_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction_mode: Option<String>,
    pub can_change_model: bool,
    pub can_effort: bool,
    pub can_reasoning_effort: bool,
    pub can_steer: bool,
    #[serde(default, skip_serializing_if = "is_empty_vec")]
    pub controls: Vec<ComposerControl>,
    pub context_window: ContextWindowBudget,
}

fn object(pairs: Vec<(&str, Value)>) -> Value {
    let mut map = Map::new();
    for (key, value) in pairs {
        if !value.is_null() {
            map.insert(key.to_string(), value);
        }
    }
    Value::Object(map)
}

fn model_option(model: &ModelInfo, agent: Option<&str>) -> ComposerControlOption {
    let available = model.available != Some(false);
    let meta = object(vec![
        ("provider", json!(&model.provider)),
        ("groupId", json!(&model.group)),
        ("contextWindow", json!(model.context_window)),
        ("maxOutputTokens", json!(model.max_output_tokens)),
        (
            "reasoningEffortOptions",
            if model.reasoning_effort_options.is_empty() {
                Value::Null
            } else {
                json!(&model.reasoning_effort_options)
            },
        ),
        (
            "defaultReasoningEffort",
            json!(&model.default_reasoning_effort),
        ),
        ("isCurrent", json!(model.is_current)),
        ("sourceId", json!(&model.source_id)),
        ("agents", json!(&model.agents)),
        (
            "agentMatches",
            json!(agent.is_none() || model.agents.is_none()),
        ),
    ]);
    ComposerControlOption {
        value: model.id.clone(),
        label: model.name.clone().unwrap_or_else(|| model.id.clone()),
        description: model.description.clone().or_else(|| model.provider.clone()),
        disabled: !available,
        reason_code: if available {
            None
        } else {
            model
                .unavailable_reason
                .clone()
                .or_else(|| Some("model.unavailable".to_string()))
        },
        meta: Some(meta),
    }
}

impl ComposerCapabilityModel {
    /// Build from a session view, an optional model catalog and an optional
    /// agent capability profile (the runtime `agent-profile` capabilities).
    pub fn from_view(
        view: &SessionView,
        models: &[ModelInfo],
        capabilities: Option<&AgentCapabilities>,
    ) -> Self {
        build_composer(
            &view.session_id,
            view.config.as_ref(),
            view.mode.as_ref(),
            view.usage.as_ref(),
            view.catalog
                .as_ref()
                .map(|catalog| catalog.models.as_slice()),
            models,
            capabilities,
        )
    }
}

#[allow(clippy::too_many_arguments)]
fn build_composer(
    session_id: &str,
    config: Option<&SessionConfigRecord>,
    mode: Option<&SessionModeInfo>,
    usage: Option<&UsageRecord>,
    catalog_models: Option<&[String]>,
    models: &[ModelInfo],
    capabilities: Option<&AgentCapabilities>,
) -> ComposerCapabilityModel {
    let agent = config.and_then(|cfg| cfg.agent.clone());
    let spec = agent.as_deref().and_then(flavor_spec);
    let agent_label = spec.map(|spec| spec.label.to_string());

    let can_change_model = capabilities
        .map(|caps| caps.model_change)
        .unwrap_or_else(|| spec.map(|spec| spec.model_change).unwrap_or(true));
    let can_effort = capabilities
        .map(|caps| caps.effort)
        .unwrap_or_else(|| spec.map(|spec| spec.effort).unwrap_or(false));
    let can_reasoning_effort = capabilities
        .map(|caps| caps.reasoning_effort)
        .unwrap_or_else(|| spec.map(|spec| spec.reasoning_effort).unwrap_or(false));
    let can_steer = capabilities
        .map(|caps| caps.steer)
        .unwrap_or_else(|| spec.map(|spec| spec.steer).unwrap_or(false));
    let permission_modes: Vec<String> = capabilities
        .and_then(|caps| caps.permission_modes.clone())
        .or_else(|| {
            spec.map(|spec| {
                spec.permission_modes
                    .iter()
                    .map(|m| (*m).to_string())
                    .collect()
            })
        })
        .unwrap_or_else(|| {
            DEFAULT_PERMISSION_MODES
                .iter()
                .map(|m| (*m).to_string())
                .collect()
        });

    // ---- agent control ----------------------------------------------------
    let agent_options: Vec<ComposerControlOption> = FLAVORS
        .iter()
        .map(|flavor| ComposerControlOption {
            value: flavor.key.to_string(),
            label: flavor.label.to_string(),
            description: None,
            disabled: !flavor.creatable && agent.as_deref() != Some(flavor.key),
            reason_code: (!flavor.creatable && agent.as_deref() != Some(flavor.key))
                .then(|| "agent.not_creatable".to_string()),
            meta: Some(json!({
                "modelChange": flavor.model_change,
                "effort": flavor.effort,
                "reasoningEffort": flavor.reasoning_effort,
                "effortWireField": flavor.effort_wire_field,
                "steer": flavor.steer,
            })),
        })
        .collect();

    // ---- model control ----------------------------------------------------
    let mut model_options: Vec<ComposerControlOption> = models
        .iter()
        .filter(|model| model.deprecated != Some(true))
        .filter(|model| match (agent.as_deref(), model.agents.as_ref()) {
            (Some(agent), Some(agents)) => agents.iter().any(|entry| entry == agent),
            _ => true,
        })
        .map(|model| model_option(model, agent.as_deref()))
        .collect();
    if model_options.is_empty()
        && let Some(catalog_models) = catalog_models
    {
        for id in catalog_models {
            model_options.push(ComposerControlOption::simple(id.clone()));
        }
    }
    let selected_model = config.and_then(|cfg| cfg.model.clone());
    if let Some(selected) = &selected_model
        && !model_options.iter().any(|option| &option.value == selected)
    {
        model_options.push(ComposerControlOption::simple(selected.clone()));
    }
    let selected_model_info = models
        .iter()
        .find(|model| selected_model.as_deref() == Some(model.id.as_str()));

    // ---- effort control ---------------------------------------------------
    let mut effort_options: Vec<String> = selected_model_info
        .map(|model| model.reasoning_effort_options.clone())
        .unwrap_or_default();
    if effort_options.is_empty() && (can_effort || can_reasoning_effort) {
        effort_options = vec![
            "default".to_string(),
            "off".to_string(),
            "minimal".to_string(),
            "low".to_string(),
            "medium".to_string(),
            "high".to_string(),
            "xhigh".to_string(),
            "max".to_string(),
            "ultra".to_string(),
        ];
    }
    sort_effort_options(&mut effort_options);
    let selected_effort = config
        .and_then(|cfg| cfg.reasoning_effort.clone())
        .or_else(|| selected_model_info.and_then(|model| model.default_reasoning_effort.clone()));
    let effort_wire_field = spec.and_then(|spec| spec.effort_wire_field.map(str::to_string));
    let effort_control_options: Vec<ComposerControlOption> = effort_options
        .iter()
        .map(|value| ComposerControlOption::simple(value.clone()))
        .collect();

    // ---- permission / interaction mode controls ---------------------------
    let permission_mode = config
        .and_then(|cfg| cfg.permission_mode.clone())
        .or_else(|| mode.and_then(|m| m.permission_mode.clone()));
    let interaction_mode = config
        .and_then(|cfg| cfg.interaction_mode.clone())
        .or_else(|| mode.and_then(|m| m.interaction_mode.clone()));
    let interaction_options = ["default", "plan", "ask"]
        .iter()
        .map(|value| ComposerControlOption::simple((*value).to_string()))
        .collect();

    let controls = vec![
        ComposerControl {
            id: "agent".to_string(),
            kind: "agent".to_string(),
            selected: agent.clone(),
            disabled: false,
            disabled_reason: None,
            linked_to: Vec::new(),
            options: agent_options,
        },
        ComposerControl {
            id: "model".to_string(),
            kind: "model".to_string(),
            selected: selected_model.clone(),
            disabled: !can_change_model,
            disabled_reason: (!can_change_model)
                .then(|| "agent.model_change_unsupported".to_string()),
            linked_to: vec!["agent".to_string()],
            options: model_options,
        },
        ComposerControl {
            id: "effort".to_string(),
            kind: "effort".to_string(),
            selected: selected_effort.clone(),
            disabled: !(can_effort || can_reasoning_effort),
            disabled_reason: (!(can_effort || can_reasoning_effort))
                .then(|| "agent.effort_unsupported".to_string()),
            linked_to: vec!["model".to_string()],
            options: effort_control_options,
        },
        ComposerControl {
            id: "permissionMode".to_string(),
            kind: "mode".to_string(),
            selected: permission_mode.clone(),
            disabled: permission_modes.is_empty(),
            disabled_reason: None,
            linked_to: vec!["agent".to_string()],
            options: permission_modes
                .iter()
                .map(|value| ComposerControlOption::simple(value.clone()))
                .collect(),
        },
        ComposerControl {
            id: "interactionMode".to_string(),
            kind: "mode".to_string(),
            selected: interaction_mode.clone(),
            disabled: false,
            disabled_reason: None,
            linked_to: Vec::new(),
            options: interaction_options,
        },
    ];

    // ---- context window budget --------------------------------------------
    let window_tokens = config
        .and_then(|cfg| cfg.context_window)
        .filter(|value| *value > 0)
        .or_else(|| {
            selected_model_info
                .and_then(|model| model.context_window)
                .filter(|value| *value > 0)
        })
        .or_else(|| {
            usage
                .and_then(|usage| usage.context_window)
                .filter(|value| *value > 0)
        });
    let used_tokens = usage
        .and_then(|usage| {
            usage
                .context_tokens
                .filter(|value| *value > 0)
                .or(usage.total_tokens.filter(|value| *value > 0))
                .or_else(|| {
                    let sum = usage.input_tokens + usage.output_tokens;
                    (sum > 0).then_some(sum)
                })
        })
        .unwrap_or(0);
    let percent = window_tokens.map(|window| {
        let raw = (used_tokens as f64 / window as f64) * 100.0;
        (raw * 10.0).round() / 10.0
    });
    let remaining_tokens = window_tokens.map(|window| (window - used_tokens).max(0));
    let severity = match percent {
        None => "unknown",
        Some(value) if value >= 90.0 => "critical",
        Some(value) if value >= 70.0 => "warning",
        Some(_) => "ok",
    };
    let mut params: BTreeMap<String, Value> = BTreeMap::new();
    params.insert("usedTokens".to_string(), json!(used_tokens));
    if let Some(window) = window_tokens {
        params.insert("windowTokens".to_string(), json!(window));
    }
    if let Some(remaining) = remaining_tokens {
        params.insert("remainingTokens".to_string(), json!(remaining));
    }
    if let Some(percent) = percent {
        params.insert("percent".to_string(), json!(percent));
    }
    let context_window = ContextWindowBudget {
        used_tokens,
        window_tokens,
        remaining_tokens,
        percent,
        severity: severity.to_string(),
        label_code: "composer.contextWindow".to_string(),
        label_params: serde_json::to_value(params).unwrap_or(Value::Null),
        compact_suggested: percent.is_some_and(|value| value >= 80.0),
    };

    ComposerCapabilityModel {
        session_id: session_id.to_string(),
        agent,
        agent_label,
        model: selected_model,
        effort: selected_effort,
        effort_wire_field,
        permission_mode,
        interaction_mode,
        can_change_model,
        can_effort,
        can_reasoning_effort,
        can_steer,
        controls,
        context_window,
    }
}

/// Standalone context-budget projection (used by `ComposerCapabilityModel`
/// and available to shells that only render the footer meter).
pub fn context_window_budget(used_tokens: i64, window_tokens: Option<i64>) -> ContextWindowBudget {
    let window_tokens = window_tokens.filter(|value| *value > 0);
    let percent = window_tokens.map(|window| {
        let raw = (used_tokens as f64 / window as f64) * 100.0;
        (raw * 10.0).round() / 10.0
    });
    let remaining_tokens = window_tokens.map(|window| (window - used_tokens).max(0));
    let severity = match percent {
        None => "unknown",
        Some(value) if value >= 90.0 => "critical",
        Some(value) if value >= 70.0 => "warning",
        Some(_) => "ok",
    };
    let mut params = Map::new();
    params.insert("usedTokens".to_string(), json!(used_tokens));
    if let Some(window) = window_tokens {
        params.insert("windowTokens".to_string(), json!(window));
    }
    if let Some(remaining) = remaining_tokens {
        params.insert("remainingTokens".to_string(), json!(remaining));
    }
    if let Some(percent) = percent {
        params.insert("percent".to_string(), json!(percent));
    }
    ContextWindowBudget {
        used_tokens,
        window_tokens,
        remaining_tokens,
        percent,
        severity: severity.to_string(),
        label_code: "composer.contextWindow".to_string(),
        label_params: Value::Object(params),
        compact_suggested: percent.is_some_and(|value| value >= 80.0),
    }
}
