//! Model picker row builders (Claude, DSH, fallback) extracted from
//! `model_catalog/plan.rs` (graduating `plan.rs` < 1,500 lines).

use std::collections::{BTreeMap, HashSet};

use berry_protocol::{
    DSH_OWN_ROUTE, ModelCatalogModel, ModelChannelSummary, catalog_route_name,
    claude_catalog_value, codex_catalog_value, dsh_model_value, source_id_of_catalog_route,
    strip_claude_1m_suffix,
};

use super::claude_plan::resolve_claude_target;
use super::plan::{
    PlanInput, Purpose, ReasonCode, dsh_plan, fixed_route, models_of, non_blank, own_source_id,
    parse_model_value, reach,
};
use super::{Snapshot, SourceEntry};

// ---------------------------------------------------------------------------
// Pickers
// ---------------------------------------------------------------------------

/// One row of a picker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickerRow {
    /// The picker's value: `src_…:<model>` for Claude Code, dsh's JSON pair
    /// for dsh.
    pub value: String,
    pub name: String,
    pub source_id: Option<String>,
    pub source_name: Option<String>,
    pub available: bool,
    pub unavailable_reason: Option<ReasonCode>,
    pub is_current: bool,
    pub efforts: Vec<String>,
}

fn effort_intensity_rank(value: &str) -> i32 {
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

pub(crate) fn efforts_of(model: &ModelCatalogModel) -> Vec<String> {
    let mut out: Vec<String> = model
        .dsh_model
        .as_ref()
        .and_then(|dsh| dsh.get("reasoningEfforts"))
        .and_then(serde_json::Value::as_object)
        .map(|efforts| efforts.keys().cloned().collect())
        .unwrap_or_default();
    // `serde_json::Map` iterates keys in alphabetical BTreeMap order
    // (`high`, `low`, `max`, `medium`, `xhigh`); sort strictly by canonical
    // ascending intensity so `max` always sits above `xhigh` and below `ultra`.
    out.sort_by(|a, b| {
        let ra = effort_intensity_rank(a);
        let rb = effort_intensity_rank(b);
        ra.cmp(&rb)
            .then_with(|| a.to_ascii_lowercase().cmp(&b.to_ascii_lowercase()))
    });
    out
}

/// The rows with a value seen before left out. A model is filed in the
/// catalog once per list of agents that serve it, so a picker asking for one
/// agent meets it twice; it is one choice. Of two, the one the machine can use
/// stays.
pub fn first_of_each_value(rows: Vec<PickerRow>) -> Vec<PickerRow> {
    let mut kept: Vec<PickerRow> = Vec::with_capacity(rows.len());
    for row in rows {
        match kept.iter_mut().find(|earlier| earlier.value == row.value) {
            None => kept.push(row),
            Some(earlier) if !earlier.available && row.available => *earlier = row,
            Some(_) => {}
        }
    }
    kept
}

/// Claude Code's picker on one machine: the ticked models of each gateway it
/// can use, its own first. The model the session is on stays listed even
/// after it was unticked.
pub fn claude_picker_rows(
    snap: &Snapshot,
    machine_id: &str,
    current: Option<(&str, &str)>,
) -> Vec<PickerRow> {
    let mut rows = Vec::new();
    let current_target = non_blank(current.map(|(_, model)| model)).and_then(|model| {
        resolve_claude_target(
            snap,
            &PlanInput {
                machine_id,
                machine: snap.machine(machine_id),
                agent: "claude",
                model: Some(model),
                model_source_id: current.map(|(source, _)| source),
                purpose: Purpose::Spawn,
                was_model: None,
            },
        )
        .target
    });
    for entry in snap.ordered_sources(machine_id, "claude") {
        if entry.source.claude.is_none() {
            continue;
        }
        let mut current_listed = false;
        let row_of = |model: &ModelCatalogModel| -> PickerRow {
            let claude_model = model.claude_model_string(&entry.source);
            let access = reach(snap, machine_id, entry, "claude");
            PickerRow {
                value: claude_catalog_value(&entry.source.id, &claude_model),
                name: model
                    .name
                    .clone()
                    .unwrap_or_else(|| strip_claude_1m_suffix(&claude_model).to_string()),
                source_id: Some(entry.source.id.clone()),
                source_name: Some(entry.source.name.clone()),
                available: access.is_ok(),
                unavailable_reason: access.err(),
                is_current: current_target.as_ref().is_some_and(|target| {
                    target.source_id() == entry.source.id && target.claude_model == claude_model
                }),
                efforts: efforts_of(model),
            }
        };
        for model in models_of(snap, &entry.source.id, "claude") {
            if !model.shown_in_picker {
                continue;
            }
            let row = row_of(model);
            if row.is_current {
                current_listed = true;
            }
            rows.push(row);
        }
        // The model the session is on stays listed even after it was unticked.
        if let Some(target) = &current_target
            && !current_listed
            && target.source_id() == entry.source.id
        {
            // The unticked current model still carries the levels the catalog
            // knows for it, so its effort picker is not emptied by the switch.
            let fallback = models_of(snap, &entry.source.id, "claude")
                .into_iter()
                .find(|model| model.claude_model_string(&entry.source) == target.claude_model);
            let fallback_efforts = fallback.map(efforts_of).unwrap_or_default();
            let mut row = row_of(&ModelCatalogModel {
                id: String::new(),
                source_id: entry.source.id.clone(),
                model: target.claude_model.clone(),
                name: None,
                claude_model: None,
                dsh_model: None,
                agents: vec!["claude".into()],
                shown_in_picker: false,
                tick_chosen: None,
                missing: None,
                origin: None,
                extra: BTreeMap::new(),
            });
            row.efforts = fallback_efforts;
            rows.push(PickerRow {
                is_current: true,
                ..row
            });
        }
    }
    rows
}

/// dsh's picker on one machine: the ticked models of each gateway it can
/// use, its own first.
pub fn dsh_picker_rows(
    snap: &Snapshot,
    machine_id: &str,
    current: Option<(&str, Option<&str>)>,
) -> Vec<PickerRow> {
    let (current_value, current_source) = current
        .map(|(value, source)| (Some(value), source))
        .unwrap_or((None, None));
    let parsed = parse_model_value(current_value);
    let machine = snap.machine(machine_id);
    let current_source_id = parsed
        .as_ref()
        .and_then(|(route, _)| source_id_of_catalog_route(route))
        .or_else(|| {
            non_blank(current_source).and_then(|id| {
                snap.source_of(id, "dsh")
                    .map(|entry| entry.source.id.clone())
            })
        })
        .or_else(|| {
            // Where the plan would put the session, for a value that names no
            // catalog route.
            let plan = dsh_plan(
                snap,
                &PlanInput {
                    machine_id,
                    machine,
                    agent: "dsh",
                    model: current_value,
                    model_source_id: current_source,
                    purpose: Purpose::Spawn,
                    was_model: None,
                },
            );
            plan.source_id
        });
    // A session saved on a source that was folded into another id (or whose
    // route was renamed) points at the canonical source: otherwise its own
    // model row is not marked current and the picker falls back to a
    // synthetic, unusable `src_…` channel.
    let current_source_id = current_source_id.map(|id| {
        snap.source_of(&id, "dsh")
            .map(|entry| entry.source.id.clone())
            .unwrap_or(id)
    });
    let current_model_id = parsed.as_ref().map(|(_, model)| model.as_str());
    let own_route_ids: HashSet<&str> = machine
        .and_then(|machine| machine.dsh.as_ref())
        .map(|dsh| {
            dsh.own_routes
                .iter()
                .map(|route| route.route_id.as_str())
                .collect()
        })
        .unwrap_or_default();
    let names_an_own_route = parsed
        .as_ref()
        .is_some_and(|(route, _)| own_route_ids.contains(route.as_str()));
    let is_current = |source_id: Option<&str>, model_id: &str, route_id: Option<&str>| -> bool {
        source_id == current_source_id.as_deref()
            && Some(model_id) == current_model_id
            && (!names_an_own_route || route_id == parsed.as_ref().map(|(route, _)| route.as_str()))
    };
    let row = |value: String,
               name: String,
               source: Option<&SourceEntry>,
               available: bool,
               reason: Option<ReasonCode>,
               is_current: bool,
               efforts: Vec<String>| PickerRow {
        value,
        name,
        source_id: source.map(|entry| entry.source.id.clone()),
        source_name: source.map(|entry| entry.source.name.clone()),
        available,
        unavailable_reason: reason,
        is_current,
        efforts,
    };
    let mut rows: Vec<PickerRow> = Vec::new();
    let Some(dsh) = machine.and_then(|machine| machine.dsh.as_ref()) else {
        return rows;
    };
    // A machine whose own dsh routes another tool wrote: its own routes with
    // every model they list, then the fixed route as pointed at the relay.
    if dsh.status == "routes" {
        if let Some(own_source_id) = &dsh.own_source_id
            && let Some(entry) = snap.source_of(own_source_id, "dsh")
        {
            for model in models_of(snap, &entry.source.id, "dsh") {
                let is_current =
                    is_current(Some(&entry.source.id), &model.model, Some(DSH_OWN_ROUTE));
                if !model.shown_in_picker && !is_current {
                    continue;
                }
                rows.push(row(
                    dsh_model_value(DSH_OWN_ROUTE, &model.model),
                    model.dsh_label(),
                    Some(entry),
                    true,
                    None,
                    is_current,
                    efforts_of(model),
                ));
            }
        }
        if let Some(fixed) = fixed_route(snap, machine_id, None) {
            for model in &fixed.models {
                let entry = snap.source_of(&model.source_id, "dsh");
                let catalog_row = entry.and_then(|entry| {
                    models_of(snap, &entry.source.id, "dsh")
                        .into_iter()
                        .find(|row| row.model == model.model.id)
                });
                let shown = catalog_row.is_some_and(|row| row.shown_in_picker);
                let is_current =
                    is_current(Some(&model.source_id), &model.model.id, Some(DSH_OWN_ROUTE));
                if !shown && !is_current {
                    continue;
                }
                rows.push(row(
                    dsh_model_value(DSH_OWN_ROUTE, &model.model.id),
                    catalog_row
                        .map(|row| row.dsh_label())
                        .unwrap_or_else(|| model.model.id.clone()),
                    entry,
                    true,
                    None,
                    is_current,
                    catalog_row.map(efforts_of).unwrap_or_default(),
                ));
            }
        }
        for route in dsh.own_routes.iter() {
            let entry = route
                .source_id
                .as_deref()
                .and_then(|source| snap.source_of(source, "dsh"));
            for model in &route.models {
                let is_current =
                    is_current(route.source_id.as_deref(), &model.id, Some(&route.route_id));
                let ticked = entry.is_some_and(|entry| {
                    models_of(snap, &entry.source.id, "dsh")
                        .iter()
                        .any(|row| row.model == model.id && row.shown_in_picker)
                });
                if !ticked && !is_current && route.source_id.is_some() {
                    continue;
                }
                let catalog_row = entry.and_then(|entry| {
                    models_of(snap, &entry.source.id, "dsh")
                        .into_iter()
                        .find(|row| row.model == model.id)
                });
                let mut picker_row = row(
                    dsh_model_value(&route.route_id, &model.id),
                    catalog_row
                        .map(|row| row.dsh_label())
                        .unwrap_or_else(|| model.name.clone().unwrap_or_else(|| model.id.clone())),
                    entry,
                    true,
                    None,
                    is_current,
                    catalog_row.map(efforts_of).unwrap_or_default(),
                );
                if picker_row.source_id.is_none() {
                    picker_row.source_id = Some(format!("local:{}", route.route_id));
                    picker_row.source_name = Some(route.route_id.clone());
                }
                rows.push(picker_row);
            }
        }
        // The gateways the machine reaches through the hub, each as a route
        // of the session, when the plan mounts them beside its own.
        let plan = dsh_plan(
            snap,
            &PlanInput {
                machine_id,
                machine,
                agent: "dsh",
                model: current_value,
                model_source_id: current_source,
                purpose: Purpose::Spawn,
                was_model: None,
            },
        );
        for route in plan
            .launch
            .iter()
            .filter_map(|launch| launch.dsh.as_ref())
            .flat_map(|dsh| dsh.routes.iter())
        {
            let Some(entry) = snap.source_of(&route.source_id, "dsh") else {
                continue;
            };
            let catalog_name = catalog_route_name(&entry.source.id);
            // A former id of this source (folded duplicate / old name) is
            // shown under the current catalog route name, with all its models.
            let is_former_alias =
                route.route != catalog_name && source_id_of_catalog_route(&route.route).is_some();
            let row_route = if is_former_alias {
                catalog_name.as_str()
            } else {
                route.route.as_str()
            };
            let is_catalog_name = row_route == catalog_name;
            for model in &entry_models(snap, &entry.source.id) {
                let is_current = is_current(Some(&entry.source.id), &model.model, Some(row_route));
                if !model.shown_in_picker && !is_current && is_catalog_name {
                    continue;
                }
                if !is_catalog_name && !is_current {
                    // A former name: listed only for the session that names it.
                    continue;
                }
                if rows
                    .iter()
                    .any(|existing| existing.value == dsh_model_value(row_route, &model.model))
                {
                    continue;
                }
                let access = reach(snap, machine_id, entry, "dsh");
                rows.push(row(
                    dsh_model_value(row_route, &model.model),
                    model.dsh_label(),
                    Some(entry),
                    access.is_ok(),
                    access.err(),
                    is_current,
                    efforts_of(model),
                ));
            }
        }
        return rows;
    }
    // A machine whose dsh the catalog fills: its own gateway's models on the
    // fixed route, then every other gateway's on its route.
    if let Some(own_id) = own_source_id(machine, "dsh")
        && let Some(entry) = snap.source_of(&own_id, "dsh")
    {
        for model in models_of(snap, &entry.source.id, "dsh") {
            let is_current = is_current(Some(&entry.source.id), &model.model, Some(DSH_OWN_ROUTE));
            if !model.shown_in_picker && !is_current {
                continue;
            }
            rows.push(row(
                dsh_model_value(DSH_OWN_ROUTE, &model.model),
                model.dsh_label(),
                Some(entry),
                true,
                None,
                is_current,
                efforts_of(model),
            ));
        }
    }
    for entry in snap.ordered_sources(machine_id, "dsh") {
        if entry.source.dsh.is_none()
            || own_source_id(machine, "dsh").as_deref() == Some(entry.source.id.as_str())
        {
            continue;
        }
        let access = reach(snap, machine_id, entry, "dsh");
        for model in models_of(snap, &entry.source.id, "dsh") {
            let route = catalog_route_name(&entry.source.id);
            let is_current = is_current(Some(&entry.source.id), &model.model, Some(&route));
            if !model.shown_in_picker && !is_current {
                continue;
            }
            rows.push(row(
                dsh_model_value(&route, &model.model),
                model.dsh_label(),
                Some(entry),
                access.is_ok(),
                access.err(),
                is_current,
                efforts_of(model),
            ));
        }
    }
    rows
}

/// Every ticked model of every gateway serving `agent`, with no machine to
/// state availability for.
pub fn picker_rows_without_machine(snap: &Snapshot, agent: &str) -> Vec<PickerRow> {
    snap.sources
        .iter()
        .filter(|entry| entry.source.serves(agent) && !entry.source.disabled)
        .flat_map(|entry| {
            models_of(snap, &entry.source.id, agent)
                .into_iter()
                .filter(|model| model.shown_in_picker)
                .map(move |model| {
                    let (value, name) = match agent {
                        "claude" => {
                            let model_string = model.claude_model_string(&entry.source);
                            (
                                claude_catalog_value(&entry.source.id, &model_string),
                                model.name.clone().unwrap_or(model_string),
                            )
                        }
                        "codex" => (
                            codex_catalog_value(&entry.source.id, &model.model),
                            model.name.clone().unwrap_or_else(|| model.model.clone()),
                        ),
                        _ => (
                            dsh_model_value(&catalog_route_name(&entry.source.id), &model.model),
                            model.dsh_label(),
                        ),
                    };
                    PickerRow {
                        value,
                        name,
                        source_id: Some(entry.source.id.clone()),
                        source_name: Some(entry.source.name.clone()),
                        available: true,
                        unavailable_reason: None,
                        is_current: false,
                        efforts: efforts_of(model),
                    }
                })
        })
        .collect()
}

/// Aggregate authoritative per-channel summaries directly from the final
/// picker rows so every client (Web, iOS, Android) gets consistent channel
/// identity, exact model counts, reachability, and current-channel resolution.
/// Resolve (1) Agent Runtime `(runtime_id, runtime_name)` and (2) wire
/// `protocol` for a catalog source.
pub fn resolve_source_meta(
    snap: &Snapshot,
    source_id: &str,
    agent: &str,
    machine_names: &std::collections::HashMap<String, String>,
) -> (Option<String>, Option<String>, Option<String>) {
    let name_of = |mid: &str| -> Option<String> {
        machine_names
            .get(mid)
            .and_then(|n| non_blank(Some(n.as_str())))
            .or_else(|| {
                snap.machines
                    .iter()
                    .find(|m| m.machine_id == mid)
                    .and_then(|m| non_blank(Some(m.record.name.as_str())))
            })
            .map(str::to_string)
    };
    let Some(entry) = snap.source_of(source_id, agent) else {
        return (None, None, None);
    };
    let src = &entry.source;
    // 1. Agent Runtime: serving_runtime_id -> relay_machine_id -> machine_id -> machines holding/reporting this source.
    let explicit_id = src
        .serving_runtime_id
        .as_deref()
        .or(src.relay_machine_id.as_deref())
        .or(src.machine_id.as_deref())
        .and_then(|s| non_blank(Some(s)));
    let (runtime_id, runtime_name) = if let Some(mid) = explicit_id {
        (Some(mid.to_string()), name_of(mid))
    } else {
        let mut holders: Vec<(String, String)> = Vec::new();
        for m in &snap.machines {
            let holds = m.record.held_here("claude").iter().any(|s| s == &src.id)
                || m.record.held_here("dsh").iter().any(|s| s == &src.id)
                || m.record.dsh.as_ref().is_some_and(|dsh| {
                    dsh.own_source_id.as_deref() == Some(src.id.as_str())
                        || dsh
                            .own_routes
                            .iter()
                            .any(|r| r.source_id.as_deref() == Some(src.id.as_str()))
                })
                || m.record
                    .claude
                    .as_ref()
                    .is_some_and(|c| c.own_source_id.as_deref() == Some(src.id.as_str()));
            if holds {
                let display = name_of(&m.machine_id).unwrap_or_else(|| m.record.name.clone());
                if !holders.iter().any(|(_, n)| n == &display) {
                    holders.push((m.machine_id.clone(), display));
                }
            }
        }
        match holders.len() {
            0 => (None, None),
            1 => (Some(holders[0].0.clone()), Some(holders[0].1.clone())),
            _ => {
                let joined = holders
                    .iter()
                    .map(|(_, n)| n.as_str())
                    .collect::<Vec<_>>()
                    .join(" · ");
                (None, Some(joined))
            }
        }
    };

    // 2. Protocol spoken to this channel for `agent`.
    let protocol = match agent {
        "claude" => Some("anthropic-messages".to_string()),
        "codex" => Some(
            src.codex
                .as_ref()
                .and_then(|c| c.protocol.as_deref())
                .and_then(|p| non_blank(Some(p)))
                .unwrap_or("openai-responses")
                .to_string(),
        ),
        _ => Some(src.dsh_protocol().to_string()),
    };

    (runtime_id, runtime_name, protocol)
}

pub fn summarize_channels(
    rows: &[PickerRow],
    snap: &Snapshot,
    agent: &str,
    machine_names: &std::collections::HashMap<String, String>,
) -> (Vec<ModelChannelSummary>, Option<String>) {
    struct Acc {
        id: String,
        name: String,
        runtime_id: Option<String>,
        runtime_name: Option<String>,
        protocol: Option<String>,
        model_count: usize,
        available_count: usize,
        reasons: Vec<Option<String>>,
        is_current: bool,
        relay_machine_name: Option<String>,
    }
    let mut order: Vec<String> = Vec::new();
    let mut map: std::collections::HashMap<String, Acc> = std::collections::HashMap::new();
    let mut current_channel_id: Option<String> = None;

    for row in rows {
        let Some(id) = row
            .source_id
            .as_deref()
            .or(row.source_name.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let name = row
            .source_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(id);
        let acc = map.entry(id.to_string()).or_insert_with(|| {
            order.push(id.to_string());
            let (runtime_id, runtime_name, protocol) =
                resolve_source_meta(snap, id, agent, machine_names);
            let relay_machine_name = snap
                .source_of(id, agent)
                .and_then(|entry| entry.source.relay_machine_id.as_deref())
                .and_then(|mid| {
                    machine_names.get(mid).cloned().or_else(|| {
                        snap.machines
                            .iter()
                            .find(|m| m.machine_id == mid)
                            .and_then(|m| non_blank(Some(m.record.name.as_str())))
                            .map(str::to_string)
                    })
                });
            Acc {
                id: id.to_string(),
                name: name.to_string(),
                runtime_id,
                runtime_name,
                protocol,
                model_count: 0,
                available_count: 0,
                reasons: Vec::new(),
                is_current: false,
                relay_machine_name,
            }
        });
        acc.model_count += 1;
        if row.available {
            acc.available_count += 1;
        } else {
            acc.reasons.push(row.unavailable_reason.map(str::to_string));
        }
        if row.is_current {
            acc.is_current = true;
            current_channel_id = Some(id.to_string());
        }
    }

    let mut available_channels = Vec::new();
    let mut unreachable_channels = Vec::new();
    for id in order {
        let Some(acc) = map.remove(&id) else {
            continue;
        };
        let available = acc.available_count > 0;
        let unavailable_reason = if available {
            None
        } else {
            let mut distinct = acc.reasons.into_iter().flatten();
            match distinct.next() {
                Some(first) if distinct.all(|r| r == first) => Some(first),
                _ => None,
            }
        };
        let summary = ModelChannelSummary {
            id: acc.id,
            name: acc.name,
            runtime_id: acc.runtime_id,
            runtime_name: acc.runtime_name,
            protocol: acc.protocol,
            model_count: acc.model_count,
            available_count: acc.available_count,
            available,
            unavailable_reason,
            is_current: acc.is_current,
            relay_machine_name: acc.relay_machine_name,
        };
        if available {
            available_channels.push(summary);
        } else {
            unreachable_channels.push(summary);
        }
    }
    available_channels.extend(unreachable_channels);
    (available_channels, current_channel_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn efforts_of_orders_by_intensity_not_alphabetically() {
        let model: ModelCatalogModel = serde_json::from_value(serde_json::json!({
            "id": "m1",
            "sourceId": "src_1",
            "model": "gemini-4-neon",
            "agents": ["dsh"],
            "shownInPicker": true,
            "dshModel": {
                "id": "gemini-4-neon",
                "reasoningEfforts": {
                    "high": "high",
                    "low": "low",
                    "max": "max",
                    "medium": "medium",
                    "xhigh": "xhigh"
                }
            }
        }))
        .expect("model");
        assert_eq!(
            efforts_of(&model),
            vec!["low", "medium", "high", "xhigh", "max"]
        );
    }

    #[test]
    fn summarize_channels_aggregates_counts_availability_and_current() {
        let rows = vec![
            PickerRow {
                value: "m1".into(),
                name: "Model 1".into(),
                source_id: Some("src_offline".into()),
                source_name: Some("离线网关".into()),
                available: false,
                unavailable_reason: Some("pinned-machine-offline"),
                is_current: false,
                efforts: vec![],
            },
            PickerRow {
                value: "m2".into(),
                name: "Model 2".into(),
                source_id: Some("src_home".into()),
                source_name: Some("家里的网关".into()),
                available: true,
                unavailable_reason: None,
                is_current: true,
                efforts: vec!["low".into(), "max".into()],
            },
            PickerRow {
                value: "m3".into(),
                name: "Model 3".into(),
                source_id: Some("src_home".into()),
                source_name: Some("家里的网关".into()),
                available: true,
                unavailable_reason: None,
                is_current: false,
                efforts: vec![],
            },
        ];
        let snap = Snapshot::default();
        let machine_names = std::collections::HashMap::new();
        let (channels, current_id) = summarize_channels(&rows, &snap, "dsh", &machine_names);
        assert_eq!(current_id.as_deref(), Some("src_home"));
        assert_eq!(channels.len(), 2);
        // Reachable channels come first, unreachable channels last.
        assert_eq!(channels[0].id, "src_home");
        assert_eq!(channels[0].name, "家里的网关");
        assert_eq!(channels[0].model_count, 2);
        assert_eq!(channels[0].available_count, 2);
        assert!(channels[0].available);
        assert!(channels[0].is_current);
        assert_eq!(channels[0].unavailable_reason, None);
        assert_eq!(channels[1].id, "src_offline");
        assert_eq!(channels[1].model_count, 1);
        assert_eq!(channels[1].available_count, 0);
        assert!(!channels[1].available);
        assert_eq!(
            channels[1].unavailable_reason.as_deref(),
            Some("pinned-machine-offline")
        );
    }
}

pub(super) fn entry_models<'a>(snap: &'a Snapshot, source_id: &str) -> Vec<&'a ModelCatalogModel> {
    models_of(snap, source_id, "dsh")
}
