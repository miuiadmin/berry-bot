//! Track 3-A: Codex CLI model launch plan (`codex_plan`).
//!
//! Extracted into its own module (respecting the `model_catalog/plan.rs`
//! monolith ratchet) so Codex gateway planning stays clean, isolated, and
//! unit-testable.

use berry_protocol::{CodexLaunch, ModelLaunchPlan};

use super::Snapshot;
use super::plan::{CatalogPlan, PickerRow, PlanInput};

/// Track 3-A: build picker rows for `GET /api/v1/models?agent=codex` so every
/// catalogued Codex gateway model is selectable as `<sourceId>:<model>`.
pub(crate) fn codex_picker_rows(snap: &Snapshot, current_model: Option<&str>) -> Vec<PickerRow> {
    let mut rows = Vec::new();
    for entry in &snap.sources {
        if entry.source.codex.is_none() {
            continue;
        }
        let sid = &entry.source.id;
        for model in snap.models.iter().filter(|m| &m.source_id == sid) {
            let value = format!("{sid}:{}", model.model);
            let is_current = current_model.is_some_and(|c| c == value || c == model.model);
            let name = model
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&model.model)
                .to_string();
            rows.push(PickerRow {
                value,
                name,
                source_id: Some(sid.clone()),
                source_name: Some(entry.source.name.clone()),
                available: true,
                unavailable_reason: None,
                is_current,
                efforts: Vec::new(),
            });
        }
    }
    rows
}

/// Build a Codex CLI launch plan when the catalog holds a Codex gateway source
/// (`source.codex.is_some()`). Supports explicit `<sourceId>:<model>` picks or
/// matching a model id on any catalogued Codex source.
pub(crate) fn codex_plan(snap: &Snapshot, input: &PlanInput) -> CatalogPlan {
    let mut plan = CatalogPlan::default();
    let raw_model = input.model.map(str::trim).filter(|m| !m.is_empty());
    let (wanted_source, wanted_model) = match raw_model.and_then(|m| m.split_once(':')) {
        Some((src, model)) if !src.trim().is_empty() && !model.trim().is_empty() => {
            (Some(src.trim()), Some(model.trim()))
        }
        _ => (None, raw_model),
    };
    let entry = snap.sources.iter().find(|entry| {
        if entry.source.codex.is_none() {
            return false;
        }
        if let Some(src) = wanted_source {
            return entry.source.covers(src, "codex");
        }
        true
    });
    let Some(entry) = entry else {
        return plan;
    };
    let model = wanted_model
        .map(str::to_string)
        .or_else(|| {
            snap.models
                .iter()
                .find(|m| m.source_id == entry.source.id)
                .map(|m| m.model.clone())
        })
        .unwrap_or_default();
    if model.is_empty() {
        return plan;
    }
    let key_here = !entry.holds_key();
    let suffix: String = entry
        .source
        .id
        .trim_start_matches("src_")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    let suffix = if suffix.is_empty() {
        "codex".to_string()
    } else {
        suffix
    };
    plan.source_id = Some(entry.source.id.clone());
    plan.model = Some(model.clone());
    plan.launch = Some(ModelLaunchPlan {
        catalog_revision: snap.revision,
        model: Some(model.clone()),
        claude: None,
        dsh: None,
        codex: Some(CodexLaunch {
            source_id: entry.source.id.clone(),
            base_url: entry.source.base_url.clone(),
            model,
            provider_id: format!("berry-{suffix}"),
            env_key: format!("BERRY_CODEX_KEY_{}", suffix.to_ascii_uppercase()),
            key_here,
        }),
    });
    if !key_here {
        plan.relay_sources = vec![format!("codex:{}", entry.source.id)];
    }
    plan
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use berry_protocol::{CatalogSourceCodex, ModelCatalogSource};

    use super::*;
    use crate::model_catalog::SourceEntry;

    #[test]
    fn codex_plan_generates_launch_and_relay_scope_when_hub_holds_key() {
        let mut snap = Snapshot::default();
        snap.revision = 4;
        snap.sources.push(SourceEntry {
            source: ModelCatalogSource {
                id: "src_a1b2c3d4".into(),
                name: "company-responses".into(),
                base_url: "https://gw.internal/v1".into(),
                codex: Some(CatalogSourceCodex {
                    protocol: Some("openai-responses".into()),
                    ..Default::default()
                }),
                has_key: true,
                ..Default::default()
            },
            sealed_key: Some(Arc::new(vec![1, 2, 3])),
            created_at: 1,
        });
        let input = PlanInput {
            machine_id: "m1",
            machine: None,
            agent: "codex",
            model: Some("src_a1b2c3d4:gpt-6.3-astra"),
            model_source_id: None,
            purpose: crate::model_catalog::plan::Purpose::Spawn,
            was_model: None,
        };
        let out = codex_plan(&snap, &input);
        assert_eq!(out.source_id.as_deref(), Some("src_a1b2c3d4"));
        assert_eq!(out.relay_sources, vec!["codex:src_a1b2c3d4"]);
        let codex = out.launch.unwrap().codex.unwrap();
        assert_eq!(codex.model, "gpt-6.3-astra");
        assert_eq!(codex.provider_id, "berry-a1b2c3d4");
        assert_eq!(codex.env_key, "BERRY_CODEX_KEY_A1B2C3D4");
        assert!(!codex.key_here);
    }
}
