//! Hub-originated session state-change events (`W5-6`).
//!
//! Manual model switches and manual title edits must be visible in the event
//! log, not only in the session row. These helpers build deterministic hub
//! events with proper transition/actor metadata and append+broadcast them.

use berry_protocol::{
    BerryEventPayload, ModelRefRecord, ModelSwitchReasonRecord, ModelTransitionRecord,
};
use serde_json::Value;

use crate::error::ApiError;
use crate::state::AppState;

fn model_ref(
    model: Option<&str>,
    source_id: Option<&str>,
    provider: Option<&str>,
) -> Option<ModelRefRecord> {
    let model = model?.trim();
    if model.is_empty() {
        return None;
    }
    Some(ModelRefRecord {
        model: model.to_string(),
        provider: provider.map(str::to_string),
        source_id: source_id.map(str::to_string),
        ..Default::default()
    })
}

/// Build a manual user model-switch transition (`user_selected`).
pub fn user_model_transition(
    session_id: &str,
    from: Option<&str>,
    to: Option<&str>,
    from_source_id: Option<&str>,
    to_source_id: Option<&str>,
    op_id: &str,
    phase: &str,
) -> ModelTransitionRecord {
    let from_ref = model_ref(from, from_source_id, None);
    let to_value = to
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or("default");
    let to_ref = Some(ModelRefRecord {
        model: to_value.to_string(),
        source_id: to_source_id.map(str::to_string),
        ..Default::default()
    });
    let from_key = from
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .unwrap_or("none");
    let switch_id = format!("ms:{session_id}:{op_id}:{from_key}->{to_value}");
    ModelTransitionRecord {
        switch_id,
        phase: phase.to_string(),
        from: from_ref,
        to: to_ref,
        previous_known: Some(from.is_some()),
        cause: "user_selected".into(),
        reason: Some(ModelSwitchReasonRecord {
            code: "user_choice".into(),
            ..Default::default()
        }),
        trigger: "user".into(),
        applies_to: Some("next_turn".into()),
        turn_id: None,
        restore_to: None,
        at: crate::state::now_ms(),
    }
}

pub async fn emit_model_transition(
    state: &AppState,
    session_id: &str,
    transition: ModelTransitionRecord,
) -> Result<(), ApiError> {
    let item_id = format!("model:{}:{}", transition.switch_id, transition.phase);
    let event = crate::queue::build_hub_event(
        session_id,
        "session.model.changed",
        &item_id,
        BerryEventPayload::SessionModelChanged { transition },
    );
    crate::mode_goal_http::append_and_broadcast_event(state, session_id, event).await?;
    Ok(())
}

/// Emit `session.title.changed` for a manual rename/clear. `title` is the new
/// title (`""` for a clear); the caller has already persisted the row.
pub async fn emit_title_changed(
    state: &AppState,
    session_id: &str,
    title: &str,
    previous_title: Option<&str>,
    actor: &str,
) -> Result<(), ApiError> {
    let cleared = title.is_empty();
    let event = crate::queue::build_hub_event(
        session_id,
        "session.title.changed",
        &state.gen_id("title"),
        BerryEventPayload::SessionTitleChanged {
            title: title.to_string(),
            previous_title: previous_title.map(str::to_string),
            actor: Some(actor.to_string()),
            reason: Some(if cleared {
                "cleared".into()
            } else if actor == "user" {
                "user_manual".into()
            } else if actor == "agent" {
                "agent_tool".into()
            } else {
                "auto_title".into()
            }),
            cleared: Some(cleared),
            applied: Some(true),
            locked: Some(!cleared),
            rename_id: Some(state.gen_id("rename")),
        },
    );
    crate::mode_goal_http::append_and_broadcast_event(state, session_id, event).await?;
    Ok(())
}

/// Read the session's `modelSourceId` metadata string when present.
pub fn source_id_from_metadata(metadata: Option<&Value>) -> Option<String> {
    metadata
        .and_then(|value| value.get("modelSourceId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_switch_transition_carries_from_to_and_stable_switch_id() {
        let transition = user_model_transition(
            "s1",
            Some("model-a"),
            Some("model-b"),
            Some("src-a"),
            Some("src-b"),
            "op1",
            "applied",
        );
        assert_eq!(transition.phase, "applied");
        assert_eq!(transition.cause, "user_selected");
        assert_eq!(transition.trigger, "user");
        assert_eq!(transition.from.as_ref().unwrap().model, "model-a");
        assert_eq!(transition.to.as_ref().unwrap().model, "model-b");
        assert_eq!(
            transition.from.as_ref().unwrap().source_id.as_deref(),
            Some("src-a")
        );
        assert_eq!(
            transition.to.as_ref().unwrap().source_id.as_deref(),
            Some("src-b")
        );
        assert_eq!(transition.switch_id, "ms:s1:op1:model-a->model-b");
        assert_eq!(transition.previous_known, Some(true));
    }

    #[test]
    fn source_id_from_metadata_reads_only_non_blank_strings() {
        assert_eq!(
            source_id_from_metadata(Some(&serde_json::json!({"modelSourceId": " src_a "}))),
            Some("src_a".to_string())
        );
        assert_eq!(
            source_id_from_metadata(Some(&serde_json::json!({"modelSourceId": "  "}))),
            None
        );
        assert_eq!(source_id_from_metadata(None), None);
    }
}
