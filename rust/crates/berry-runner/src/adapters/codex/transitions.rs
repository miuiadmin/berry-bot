//! Codex title/config/model-transition notification handling (W5-6),
//! split from `codex/mod.rs` to keep production lines under the ratchet.

use super::*;

pub(super) fn thread_name_updated(state: &mut CodexTurnState, params: &Value) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    let raw = params
        .get("threadName")
        .or_else(|| params.get("name"))
        .or_else(|| params.get("title"));
    match raw {
        Some(Value::Null) => vec![make_event(
            state,
            BerryEventPayload::SessionTitleChanged {
                title: String::new(),
                previous_title: None,
                actor: Some("agent".into()),
                reason: Some("cleared".into()),
                cleared: Some(true),
                applied: Some(true),
                locked: Some(false),
                rename_id: None,
            },
            None,
        )],
        Some(Value::String(text)) if text.trim().is_empty() => vec![make_event(
            state,
            BerryEventPayload::SessionTitleChanged {
                title: String::new(),
                previous_title: None,
                actor: Some("agent".into()),
                reason: Some("cleared".into()),
                cleared: Some(true),
                applied: Some(true),
                locked: Some(false),
                rename_id: None,
            },
            None,
        )],
        Some(Value::String(text)) => vec![make_event(
            state,
            BerryEventPayload::SessionTitleChanged {
                title: text.trim().to_string(),
                previous_title: None,
                actor: Some("agent".into()),
                reason: Some("agent_title".into()),
                cleared: Some(false),
                applied: Some(true),
                locked: Some(false),
                rename_id: None,
            },
            None,
        )],
        _ => vec![],
    }
}

pub(super) fn thread_settings_updated(
    state: &mut CodexTurnState,
    params: &Value,
) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    let settings = params
        .get("threadSettings")
        .filter(|v| v.is_object())
        .unwrap_or(params);
    let previous_model = state.model.clone();
    let mut config = berry_protocol::SessionConfigRecord {
        reason: Some("settings".to_string()),
        ..Default::default()
    };
    let mut model_changed_to: Option<String> = None;
    if let Some(model) = get_str(settings, &["model"]) {
        if previous_model.as_deref() != Some(model.as_str()) {
            model_changed_to = Some(model.clone());
        }
        config.model = Some(model);
    }
    if let Some(effort) = get_str(settings, &["effort", "reasoningEffort"]) {
        config.reasoning_effort = Some(effort);
    }
    if let Some(provider) = get_str(settings, &["modelProvider", "provider"]) {
        config.provider = Some(provider);
    }
    if let Some(cwd) = get_str(settings, &["cwd"]) {
        config.cwd = Some(cwd);
    }
    let collaboration = settings
        .get("collaborationMode")
        .or_else(|| settings.get("collaboration_mode"));
    let interaction_mode = match collaboration {
        Some(Value::String(mode)) if !mode.is_empty() => Some(mode.clone()),
        Some(value) if value.is_object() => get_str(value, &["mode"]),
        _ => None,
    };
    if let Some(mode) = interaction_mode {
        config.interaction_mode = Some(mode);
    }
    match settings
        .get("approvalPolicy")
        .or_else(|| settings.get("approval_policy"))
    {
        Some(Value::String(policy)) if !policy.is_empty() => {
            config.approval_policy = Some(policy.clone());
        }
        Some(value) if !value.is_null() => {
            config
                .extra
                .insert("approvalPolicy".to_string(), value.clone());
        }
        _ => {}
    }
    if let Some(reviewer) = get_str(settings, &["approvalsReviewer", "approvals_reviewer"]) {
        config
            .extra
            .insert("approvalsReviewer".to_string(), json!(reviewer));
    }
    if let Some(sandbox) = settings
        .get("sandboxPolicy")
        .or_else(|| settings.get("sandbox_policy"))
    {
        config.sandbox_mode = sandbox
            .as_str()
            .map(String::from)
            .or_else(|| get_str(sandbox, &["type"]));
    }
    if config.model.is_some()
        || config.reasoning_effort.is_some()
        || config.provider.is_some()
        || config.interaction_mode.is_some()
        || config.approval_policy.is_some()
        || config.sandbox_mode.is_some()
        || !config.extra.is_empty()
    {
        let mut out = Vec::new();
        if let Some(to_model) = model_changed_to {
            let session_key = state
                .session_id
                .clone()
                .unwrap_or_else(|| state.turn_id.clone());
            let from_key = previous_model.as_deref().unwrap_or("unknown");
            let transition = berry_protocol::ModelTransitionRecord {
                switch_id: format!("ms:{session_key}:{}:{from_key}->{to_model}", state.turn_id),
                phase: "applied".into(),
                from: previous_model
                    .clone()
                    .map(|model| berry_protocol::ModelRefRecord {
                        model,
                        ..Default::default()
                    }),
                to: Some(berry_protocol::ModelRefRecord {
                    model: to_model.clone(),
                    ..Default::default()
                }),
                previous_known: Some(previous_model.is_some()),
                cause: "config_sync".into(),
                reason: Some(berry_protocol::ModelSwitchReasonRecord {
                    code: "config_sync".into(),
                    ..Default::default()
                }),
                trigger: "system".into(),
                applies_to: Some("session".into()),
                turn_id: state.native_turn_id.clone(),
                restore_to: None,
                at: std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
            };
            state.model = Some(to_model);
            out.push(make_event(
                state,
                BerryEventPayload::SessionModelChanged { transition },
                None,
            ));
        }
        out.push(make_event(
            state,
            BerryEventPayload::SessionConfigChanged { config },
            None,
        ));
        out
    } else {
        vec![]
    }
}

pub(super) fn model_rerouted(state: &mut CodexTurnState, params: &Value) -> Vec<AdapterEvent> {
    apply_scope(state, params);
    let from_model = get_str(params, &["fromModel", "from_model"]).or_else(|| state.model.clone());
    let to_model = get_str(params, &["toModel", "to_model"]);
    if let Some(to) = to_model.as_ref() {
        state.model = Some(to.clone());
    }
    let raw_reason = get_str(params, &["reason"]);
    let session_key = state
        .session_id
        .clone()
        .unwrap_or_else(|| state.turn_id.clone());
    let from_key = from_model.as_deref().unwrap_or("unknown");
    let to_key = to_model.as_deref().unwrap_or("unknown");
    let turn_id = get_str(params, &["turnId", "turn_id"]).or_else(|| state.native_turn_id.clone());
    let transition = berry_protocol::ModelTransitionRecord {
        switch_id: format!("ms:{session_key}:{}:{from_key}->{to_key}", state.turn_id),
        phase: "applied".into(),
        from: from_model
            .clone()
            .map(|model| berry_protocol::ModelRefRecord {
                model,
                ..Default::default()
            }),
        to: to_model
            .as_ref()
            .map(|model| berry_protocol::ModelRefRecord {
                model: model.clone(),
                ..Default::default()
            }),
        previous_known: Some(from_model.is_some()),
        cause: "provider_reroute".into(),
        reason: Some(berry_protocol::ModelSwitchReasonRecord {
            code: "provider_reroute".into(),
            text: raw_reason.clone(),
            native_code: raw_reason.clone(),
            ..Default::default()
        }),
        trigger: "system".into(),
        applies_to: Some("current_turn".into()),
        turn_id,
        restore_to: None,
        at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
    };
    let config = berry_protocol::SessionConfigRecord {
        model: to_model.clone(),
        previous_model: from_model.clone(),
        model_change_reason: Some("provider_reroute".into()),
        ..Default::default()
    };
    let mut out = vec![make_event(
        state,
        BerryEventPayload::SessionConfigChanged { config },
        None,
    )];
    out.push(make_event(
        state,
        BerryEventPayload::SessionModelChanged { transition },
        None,
    ));
    out
}
