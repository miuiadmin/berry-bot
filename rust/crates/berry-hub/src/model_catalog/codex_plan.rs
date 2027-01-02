//! Track 3-A/3-A2: Codex CLI model launch plan and picker rows.
//!
//! Codex 0.180 speaks OpenAI Responses only (the chat wire API was removed).
//! A Codex gateway is usable through the hub's relay while the hub holds its
//! key: the runner injects a per-turn provider pointing at the relay plus an
//! ephemeral env key, and never touches `~/.codex`. A gateway the hub holds
//! no key for — a loopback one, a machine-held one, or one with no key at
//! all — is reported unavailable rather than silently falling back to the
//! machine's own Codex configuration.

use berry_protocol::{
    CODEX_DEFAULT_PROTOCOL, CodexLaunch, ModelCatalogModel, ModelLaunchPlan, codex_catalog_value,
    parse_codex_catalog_value,
};

use super::Snapshot;
use super::SourceEntry;
use super::plan::{
    CatalogPlan, PickerRow, PlanInput, Purpose, Reach, efforts_of, models_of, non_blank, reach,
    relay_source_ids,
};

const CODEX_ALIASES: &[&str] = &["default", "auto"];

/// Whether a Codex gateway can be called from `machine_id` (or, without a
/// machine, through the hub at all): only a hub-held key over the relay with
/// a Responses protocol. `Err` names the reason a picker shows.
fn access(
    snap: &Snapshot,
    machine_id: Option<&str>,
    entry: &SourceEntry,
) -> Result<(), &'static str> {
    if entry.source.disabled {
        return Err("gateway-disabled");
    }
    if entry.source.codex_protocol() != CODEX_DEFAULT_PROTOCOL {
        return Err("protocol-unsupported");
    }
    match machine_id {
        Some(machine_id) => match reach(snap, machine_id, entry, "codex") {
            Ok(Reach::Relay) => Ok(()),
            Ok(Reach::Direct) => Err("codex-direct-unsupported"),
            Err(reason) => Err(reason),
        },
        None => {
            if entry.sealed_key.is_some() {
                Ok(())
            } else {
                Err("no-key")
            }
        }
    }
}

fn label(model: &ModelCatalogModel) -> String {
    model
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(&model.model)
        .to_string()
}

fn provider_suffix(source_id: &str) -> String {
    let suffix: String = source_id
        .trim_start_matches("src_")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    if suffix.is_empty() {
        "codex".to_string()
    } else {
        suffix
    }
}

/// Picker rows for `GET /api/v1/models?agent=codex`: the ticked models of
/// every Codex gateway able to serve the machine, its own first; the model
/// the session is on stays listed even after it was unticked.
pub(crate) fn codex_picker_rows(
    snap: &Snapshot,
    machine_id: Option<&str>,
    current: Option<&str>,
) -> Vec<PickerRow> {
    let current = non_blank(current);
    let sources: Vec<&SourceEntry> = match machine_id {
        Some(machine_id) => snap.ordered_sources(machine_id, "codex"),
        None => snap
            .sources
            .iter()
            .filter(|entry| entry.source.serves("codex") && !entry.source.disabled)
            .collect(),
    };
    let mut rows = Vec::new();
    let mut current_listed = false;
    for entry in &sources {
        let availability = access(snap, machine_id, entry);
        for model in models_of(snap, &entry.source.id, "codex") {
            let value = codex_catalog_value(&entry.source.id, &model.model);
            let is_current = current.is_some_and(|c| c == value || c == model.model);
            if !model.shown_in_picker && !is_current {
                continue;
            }
            if is_current {
                current_listed = true;
            }
            rows.push(PickerRow {
                value,
                name: label(model),
                source_id: Some(entry.source.id.clone()),
                source_name: Some(entry.source.name.clone()),
                available: availability.is_ok(),
                unavailable_reason: availability.err(),
                is_current,
                efforts: efforts_of(model),
            });
        }
    }
    // The current model stays listed when its gateway was unticked from the
    // picker or is momentarily unreachable: the session must see its choice.
    if let Some(current) = current
        && !current_listed
        && let Some((source_id, model)) = parse_codex_catalog_value(current)
        && let Some(entry) = snap.source_of(&source_id, "codex")
    {
        let availability = access(snap, machine_id, entry);
        rows.push(PickerRow {
            value: codex_catalog_value(&entry.source.id, &model),
            name: model,
            source_id: Some(entry.source.id.clone()),
            source_name: Some(entry.source.name.clone()),
            available: availability.is_ok(),
            unavailable_reason: availability.err(),
            is_current: true,
            efforts: Vec::new(),
        });
    }
    rows
}

/// Build a Codex CLI launch plan. Only hub-relayed gateways work today; an
/// explicit model that no gateway can use sets `unavailable` (which refuses a
/// `Switch`), while a stored one that is out of reach records
/// `target_unavailable` and leaves the session to its machine's own setup.
pub(crate) fn codex_plan(snap: &Snapshot, input: &PlanInput) -> CatalogPlan {
    let mut plan = CatalogPlan::default();
    let machine_id = input.machine_id;
    let sources = snap.ordered_sources(machine_id, "codex");
    let raw = non_blank(input.model);
    let parsed = raw.and_then(parse_codex_catalog_value);

    let mut wanted_source: Option<String> = parsed.as_ref().map(|(source, _)| source.clone());
    let mut wanted_model: Option<String> = parsed.as_ref().map(|(_, model)| model.clone());
    if wanted_source.is_none() {
        if let Some(model) = raw.filter(|model| !CODEX_ALIASES.contains(model)) {
            if let Some(source_id) = input.model_source_id
                && let Some(entry) = snap.source_of(source_id, "codex")
                && entry.source.serves("codex")
            {
                wanted_source = Some(entry.source.id.clone());
                wanted_model = Some(model.to_string());
            } else if let Some(entry) = sources.iter().find(|entry| {
                snap.models.iter().any(|row| {
                    row.source_id == entry.source.id
                        && row.model == model
                        && row.agents.iter().any(|agent| agent == "codex")
                })
            }) {
                wanted_source = Some(entry.source.id.clone());
                wanted_model = Some(model.to_string());
            } else if input.purpose == Purpose::Switch {
                plan.unavailable = Some((model.to_string(), "model-unknown"));
                return plan;
            }
        } else if let Some(source_id) = input.model_source_id
            && let Some(entry) = snap.source_of(source_id, "codex")
        {
            wanted_source = Some(entry.source.id.clone());
        }
    }

    let chosen: Option<(&SourceEntry, String)> =
        if let (Some(source_id), Some(model)) = (&wanted_source, &wanted_model) {
            snap.source_of(source_id, "codex")
                .map(|entry| (entry, model.clone()))
                .or_else(|| {
                    sources
                        .iter()
                        .copied()
                        .find(|entry| entry.source.id == *source_id)
                        .map(|entry| (entry, model.clone()))
                })
        } else if let Some(source_id) = &wanted_source {
            snap.source_of(source_id, "codex").and_then(|entry| {
                let mut models = models_of(snap, &entry.source.id, "codex");
                models.sort_by_key(|model| !model.shown_in_picker);
                models.first().map(|model| (entry, model.model.clone()))
            })
        } else {
            // Default: the first reachable gateway with a model (ticked first).
            sources.iter().find_map(|entry| {
                access(snap, Some(machine_id), entry).ok()?;
                let mut models = models_of(snap, &entry.source.id, "codex");
                models.sort_by_key(|model| !model.shown_in_picker);
                models.first().map(|model| (*entry, model.model.clone()))
            })
        };

    let Some((entry, model)) = chosen else {
        if let Some(model) = raw
            && wanted_model.is_none()
            && input.purpose == Purpose::Switch
        {
            plan.unavailable = Some((model.to_string(), "model-unknown"));
        }
        return plan;
    };
    if let Err(reason) = access(snap, Some(machine_id), entry) {
        if input.purpose == Purpose::Switch || wanted_source.is_some() {
            plan.unavailable = Some((model, reason));
        } else {
            plan.target_unavailable = Some((model, reason));
        }
        return plan;
    }
    let suffix = provider_suffix(&entry.source.id);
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
            model: model.clone(),
            provider_id: format!("berry-{suffix}"),
            env_key: format!("BERRY_CODEX_KEY_{}", suffix.to_ascii_uppercase()),
            key_here: false,
        }),
    });
    plan.relay_sources = relay_source_ids(snap, "codex", &entry.source.id);
    plan
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use berry_protocol::{CatalogSourceCodex, ModelCatalogModel, ModelCatalogSource};

    use super::*;
    use crate::model_catalog::SourceEntry;

    fn source(id: &str, has_key: bool, disabled: bool) -> SourceEntry {
        SourceEntry {
            source: ModelCatalogSource {
                id: id.into(),
                name: "company-responses".into(),
                base_url: "https://gw.internal/v1".into(),
                codex: Some(CatalogSourceCodex {
                    protocol: Some("openai-responses".into()),
                    ..Default::default()
                }),
                disabled,
                has_key,
                ..Default::default()
            },
            sealed_key: has_key.then(|| Arc::new(vec![1, 2, 3])),
            created_at: 1,
        }
    }

    fn model(source_id: &str, model: &str, shown: bool) -> ModelCatalogModel {
        ModelCatalogModel {
            id: format!("m_{model}"),
            source_id: source_id.into(),
            model: model.into(),
            agents: vec!["codex".into()],
            shown_in_picker: shown,
            ..Default::default()
        }
    }

    fn input<'a>(machine_id: &'a str, model: Option<&'a str>) -> PlanInput<'a> {
        PlanInput {
            machine_id,
            machine: None,
            agent: "codex",
            model,
            model_source_id: None,
            purpose: Purpose::Spawn,
            was_model: None,
        }
    }

    #[test]
    fn a_hub_held_codex_gateway_plans_a_relay_launch() {
        let mut snap = Snapshot {
            revision: 4,
            ..Default::default()
        };
        snap.sources.push(source("src_a1b2c3d4", true, false));
        snap.models
            .push(model("src_a1b2c3d4", "gpt-6.3-astra", true));
        let out = codex_plan(&snap, &input("m1", Some("src_a1b2c3d4:gpt-6.3-astra")));
        assert_eq!(out.source_id.as_deref(), Some("src_a1b2c3d4"));
        let codex = out.launch.unwrap().codex.unwrap();
        assert_eq!(codex.model, "gpt-6.3-astra");
        assert_eq!(codex.provider_id, "berry-a1b2c3d4");
        assert_eq!(codex.env_key, "BERRY_CODEX_KEY_A1B2C3D4");
        assert!(!codex.key_here);
        assert_eq!(out.relay_sources, vec!["codex:src_a1b2c3d4"]);
    }

    #[test]
    fn a_codex_gateway_without_a_hub_key_is_unavailable_not_a_local_fallback() {
        let mut snap = Snapshot::default();
        snap.sources.push(source("src_a1b2c3d4", false, false));
        snap.models
            .push(model("src_a1b2c3d4", "gpt-6.3-astra", true));
        let mut plan_input = input("m1", Some("src_a1b2c3d4:gpt-6.3-astra"));
        plan_input.purpose = Purpose::Switch;
        let out = codex_plan(&snap, &plan_input);
        assert!(out.launch.is_none());
        assert_eq!(
            out.unavailable,
            Some(("gpt-6.3-astra".to_string(), "no-key"))
        );
    }

    #[test]
    fn disabled_and_unsupported_protocol_codex_gateways_are_unavailable() {
        let mut snap = Snapshot::default();
        snap.sources.push(source("src_disabled", true, true));
        snap.models
            .push(model("src_disabled", "gpt-6.3-astra", true));
        let mut plan_input = input("m1", Some("src_disabled:gpt-6.3-astra"));
        plan_input.purpose = Purpose::Switch;
        let out = codex_plan(&snap, &plan_input);
        assert_eq!(
            out.unavailable,
            Some(("gpt-6.3-astra".to_string(), "gateway-disabled"))
        );

        let mut snap = Snapshot::default();
        let mut entry = source("src_badproto", true, false);
        entry.source.codex = Some(CatalogSourceCodex {
            protocol: Some("openai-completions".into()),
            ..Default::default()
        });
        snap.sources.push(entry);
        snap.models
            .push(model("src_badproto", "gpt-6.3-astra", true));
        let mut plan_input = input("m1", Some("src_badproto:gpt-6.3-astra"));
        plan_input.purpose = Purpose::Switch;
        let out = codex_plan(&snap, &plan_input);
        assert_eq!(
            out.unavailable,
            Some(("gpt-6.3-astra".to_string(), "protocol-unsupported"))
        );
    }

    #[test]
    fn picker_rows_show_ticked_models_and_keep_an_unticked_current_one() {
        let mut snap = Snapshot::default();
        snap.sources.push(source("src_a1b2c3d4", true, false));
        snap.models
            .push(model("src_a1b2c3d4", "gpt-6.3-astra", true));
        snap.models
            .push(model("src_a1b2c3d4", "gpt-6.2-sol", false));
        let rows = codex_picker_rows(&snap, Some("m1"), Some("src_a1b2c3d4:gpt-6.2-sol"));
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].value, "src_a1b2c3d4:gpt-6.3-astra");
        assert!(rows[0].available);
        assert!(rows[1].is_current);
        assert_eq!(rows[1].value, "src_a1b2c3d4:gpt-6.2-sol");
    }
}
