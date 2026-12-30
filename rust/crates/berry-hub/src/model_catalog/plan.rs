//! Building a session's launch plan from the catalog (port of the legacy
//! hub's `buildModelLaunchPlan`), and the rows its pickers list.
//!
//! The plan says how the agent on `machine` reaches the session's model: for
//! Claude Code the gateway and the model seats, for dsh the routes of the
//! session's overlay. No key is in it. A gateway is reached through the hub's
//! relay when the hub holds its key ([`Reach::Relay`]); directly by the
//! machine when the gateway is on its own loopback address, or when only the
//! machine holds the key ([`Reach::Direct`]). A gateway nobody holds a key
//! for cannot be used from this machine, and the plan says so with a reason.

use std::collections::{BTreeMap, HashSet};

use berry_protocol::{
    CLAUDE_LAUNCH_BLANK_ENV_KEYS, ClaudeLaunch, DSH_DEFAULT_PROTOCOL, DSH_OWN_ROUTE, DshFixedModel,
    DshFixedRoute, DshLaunch, DshModelEntry, DshOwnRoute, DshOwnRouteModel, DshOwnRouteRow,
    DshRoute, ModelCatalogMachine, ModelCatalogModel, ModelCatalogSource, ModelLaunchPlan,
    catalog_key_env_name, catalog_route_name, claude_catalog_value, codex_catalog_value,
    dsh_model_value, normalize_claude_1m_suffix, parse_claude_catalog_value, parse_dsh_model_value,
    source_id_of_catalog_route, strip_claude_1m_suffix,
};

use super::{Snapshot, SourceEntry};

/// Why a model cannot be used where a session runs (shown on the pickers).
pub type ReasonCode = &'static str;

/// What a plan may carry (the legacy contract's limits).
pub const LIMIT_RELAY_SOURCES: usize = 64;
pub const LIMIT_ROUTES: usize = 32;
pub const LIMIT_ROUTE_MODELS: usize = 2000;
pub const LIMIT_FIXED_MODELS: usize = 500;

const CLAUDE_ALIASES: &[&str] = &[
    "default", "auto", "opus", "sonnet", "haiku", "fable", "opusplan",
];
const ALIAS_SEAT_KEYS: &[(&str, &str)] = &[
    ("opus", "ANTHROPIC_DEFAULT_OPUS_MODEL"),
    ("sonnet", "ANTHROPIC_DEFAULT_SONNET_MODEL"),
    ("haiku", "ANTHROPIC_DEFAULT_HAIKU_MODEL"),
    ("fable", "ANTHROPIC_DEFAULT_FABLE_MODEL"),
];

/// How a machine reaches a gateway it can use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    /// Through the hub's relay, with the session's token.
    Relay,
    /// The machine itself, with its own key.
    Direct,
}

/// Why a session is being planned: `Switch` refuses a model this machine
/// cannot use; `Spawn` starts the session on another one and says so.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Purpose {
    #[default]
    Spawn,
    Switch,
}

/// What the catalog says for a session.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogPlan {
    pub launch: Option<ModelLaunchPlan>,
    /// `claude:src_…` / `dsh:src_…`: the gateways reached through the relay.
    pub relay_sources: Vec<String>,
    /// The gateway the session will run on, when it is one of the catalog's.
    pub source_id: Option<String>,
    /// The model string native to the agent; `None` keeps what the session has.
    pub model: Option<String>,
    /// The asked-for model cannot be used on this machine (an explicit pick).
    pub unavailable: Option<(String, ReasonCode)>,
    /// The asked-for model could not be used and another was chosen instead.
    pub fallback: Option<(String, String, Option<ReasonCode>)>,
    /// The session keeps its model, on a gateway out of reach just now.
    pub target_unavailable: Option<(String, ReasonCode)>,
}

/// What a plan is made for.
#[derive(Debug, Clone, Copy, Default)]
pub struct PlanInput<'a> {
    pub machine_id: &'a str,
    pub machine: Option<&'a ModelCatalogMachine>,
    pub agent: &'a str,
    /// The session's model as stored.
    pub model: Option<&'a str>,
    /// The gateway the session last ran on.
    pub model_source_id: Option<&'a str>,
    pub purpose: Purpose,
    /// With `Switch`: the model the session is on now, as stored.
    pub was_model: Option<&'a str>,
}

pub(crate) fn non_blank(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// The gateway behind the machine's fixed dsh route (or its Claude Code
/// gateway), on a machine whose agent setup the catalog manages.
fn own_source_id(machine: Option<&ModelCatalogMachine>, agent: &str) -> Option<String> {
    let machine = machine?;
    match agent {
        "claude" => machine
            .claude
            .as_ref()
            .filter(|claude| claude.status == "managed")
            .and_then(|claude| claude.own_source_id.clone()),
        "dsh" => machine
            .dsh
            .as_ref()
            .filter(|dsh| dsh.status == "managed")
            .and_then(|dsh| dsh.own_source_id.clone()),
        _ => None,
    }
}

fn held_here(machine: Option<&ModelCatalogMachine>, agent: &str) -> HashSet<String> {
    machine
        .map(|machine| machine.held_here(agent))
        .unwrap_or_default()
        .into_iter()
        .collect()
}

pub(crate) fn models_of<'a>(
    snap: &'a Snapshot,
    source_id: &str,
    agent: &str,
) -> Vec<&'a ModelCatalogModel> {
    snap.models
        .iter()
        .filter(|model| model.source_id == source_id && model.agents.iter().any(|a| a == agent))
        .collect()
}

impl Snapshot {
    /// The gateway `id` names for `agent`: itself, or the one it was merged
    /// into.
    pub fn source_of(&self, id: &str, agent: &str) -> Option<&SourceEntry> {
        self.sources
            .iter()
            .find(|entry| entry.source.covers(id, agent))
    }

    /// How `machine` reaches the gateway `id` for `agent`, when it can.
    pub fn reach_to(&self, machine_id: &str, id: &str, agent: &str) -> Result<Reach, ReasonCode> {
        let entry = self.source_of(id, agent).ok_or("no-key")?;
        reach(self, machine_id, entry, agent)
    }

    /// The gateways that serve `agent`, the machine's own ones first.
    pub(crate) fn ordered_sources<'a>(
        &'a self,
        machine_id: &str,
        agent: &str,
    ) -> Vec<&'a SourceEntry> {
        let own = held_here(self.machine(machine_id), agent);
        let mut sources: Vec<&SourceEntry> = self
            .sources
            .iter()
            .filter(|entry| entry.source.serves(agent) && !entry.source.disabled)
            .collect();
        sources.sort_by_key(|entry| !own.contains(&entry.source.id));
        sources
    }

    fn default_source(&self, machine_id: &str, agent: &str) -> Option<&SourceEntry> {
        self.ordered_sources(machine_id, agent)
            .into_iter()
            .find(|entry| reach(self, machine_id, entry, agent).is_ok())
    }
}

pub(crate) fn reach(
    snap: &Snapshot,
    machine_id: &str,
    entry: &SourceEntry,
    agent: &str,
) -> Result<Reach, ReasonCode> {
    let source = &entry.source;
    if !source.serves(agent) {
        return Err("no-key");
    }
    if source.disabled {
        return Err("gateway-disabled");
    }
    // A gateway on a machine's own loopback address is that machine's (the
    // catalog says so in `machineId` when a read files it): only that machine
    // can reach it, and it does so itself.
    if source.machine_id.is_some() {
        return if source.machine_id.as_deref() == Some(machine_id) {
            Ok(Reach::Direct)
        } else {
            Err("machine-local")
        };
    }
    // A machine that already holds this gateway's key reaches it directly
    // with its own configuration: sending the call through the hub (and for
    // a gateway the hub cannot reach, back to the same machine as a relay)
    // only adds a hop and hides the direct path from the plan.
    if held_here(snap.machine(machine_id), agent).contains(&source.id) {
        return Ok(Reach::Direct);
    }
    if entry.sealed_key.is_some() {
        return Ok(Reach::Relay);
    }
    // The hub holds no key and this machine has none of its own.
    Err("no-key")
}

fn is_active_for(machine: Option<&ModelCatalogMachine>, agent: &str) -> bool {
    machine.is_some_and(|machine| machine.is_active_for(agent))
}

/// The catalog is switched off or empty of gateways: it says nothing.
fn is_off(snap: &Snapshot) -> bool {
    snap.disabled || snap.sources.is_empty()
}

/// Keep within what a plan may carry: the current entries, then the ticked
/// ones, then the rest.
fn within_limit<T: Clone>(
    items: &[T],
    is_current: impl Fn(&T) -> bool,
    is_ticked: impl Fn(&T) -> bool,
    limit: usize,
) -> Vec<T> {
    if items.len() <= limit {
        return items.to_vec();
    }
    let (current, rest): (Vec<&T>, Vec<&T>) = items.iter().partition(|item| is_current(item));
    let (ticked, other): (Vec<&T>, Vec<&T>) = rest.into_iter().partition(|item| is_ticked(item));
    current
        .into_iter()
        .chain(ticked)
        .chain(other)
        .take(limit)
        .cloned()
        .collect()
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

struct ClaudeTarget<'a> {
    source: &'a SourceEntry,
    claude_model: String,
}

impl ClaudeTarget<'_> {
    fn source_id(&self) -> &str {
        &self.source.source.id
    }
}

fn row_for_claude_model<'a>(
    snap: &'a Snapshot,
    source: &SourceEntry,
    claude_model: &str,
) -> Option<&'a ModelCatalogModel> {
    let bare = strip_claude_1m_suffix(claude_model);
    let rows = models_of(snap, &source.source.id, "claude");
    rows.iter()
        .copied()
        .find(|model| model.claude_model_string(&source.source) == claude_model)
        .or_else(|| {
            rows.iter()
                .copied()
                .find(|model| model.model == bare || model.claude_model.as_deref() == Some(bare))
        })
}

/// The row a gateway starts a session on: the one already picked when it
/// exists, else the first shown, else the first.
fn default_row<'a>(
    snap: &'a Snapshot,
    source: &SourceEntry,
    agent: &str,
    prefer: Option<&str>,
) -> Option<&'a ModelCatalogModel> {
    let rows = models_of(snap, &source.source.id, agent);
    if let Some(prefer) = non_blank(prefer) {
        let bare = strip_claude_1m_suffix(prefer);
        if agent == "claude"
            && let Some(row) = rows
                .iter()
                .copied()
                .find(|model| model.claude_model_string(&source.source) == prefer)
        {
            return Some(row);
        }
        if let Some(row) = rows.iter().copied().find(|model| model.model == bare) {
            return Some(row);
        }
    }
    rows.iter()
        .copied()
        .find(|model| model.shown_in_picker)
        .or_else(|| rows.first().copied())
}

struct ResolvedClaude<'a> {
    target: Option<ClaudeTarget<'a>>,
    unavailable: Option<(String, ReasonCode)>,
    fallback: Option<String>,
    fallback_reason: Option<ReasonCode>,
}

fn resolve_claude_target<'a>(snap: &'a Snapshot, input: &PlanInput) -> ResolvedClaude<'a> {
    let machine_id = input.machine_id;
    let machine = input.machine;
    let own_id = own_source_id(machine, "claude");
    let none = ResolvedClaude {
        target: None,
        unavailable: None,
        fallback: None,
        fallback_reason: None,
    };
    // A model of the catalog that no gateway this machine can use just now
    // has: why the gateway that has it is out of reach.
    let out_of_reach = |claude_model: &str| -> Option<ReasonCode> {
        let bare = strip_claude_1m_suffix(claude_model);
        snap.sources
            .iter()
            .filter(|entry| {
                entry.source.claude.is_some()
                    && models_of(snap, &entry.source.id, "claude")
                        .iter()
                        .any(|model| {
                            model.model == bare || model.claude_model.as_deref() == Some(bare)
                        })
            })
            .find_map(|entry| reach(snap, machine_id, entry, "claude").err())
    };
    let usable = |source_id: Option<&str>| -> Option<&'a SourceEntry> {
        let id = source_id?;
        let entry = snap.source_of(id, "claude")?;
        reach(snap, machine_id, entry, "claude").ok()?;
        Some(entry)
    };
    let gateway_default = |source: &'a SourceEntry| -> ClaudeTarget<'a> {
        if Some(source.source.id.as_str()) == own_id.as_deref()
            && let Some(claude) = machine.and_then(|machine| machine.claude.as_ref())
        {
            let seat = claude.seats.get("ANTHROPIC_MODEL").map(String::as_str);
            let named = seat.filter(|seat| !CLAUDE_ALIASES.contains(seat));
            let row = named
                .and_then(|seat| row_for_claude_model(snap, source, seat))
                .or_else(|| default_row(snap, source, "claude", None));
            let claude_model = match row {
                Some(row) => row.claude_model_string(&source.source),
                None => named.unwrap_or("").to_string(),
            };
            return ClaudeTarget {
                source,
                claude_model,
            };
        }
        let row = default_row(snap, source, "claude", None);
        ClaudeTarget {
            source,
            claude_model: row
                .map(|row| row.claude_model_string(&source.source))
                .unwrap_or_default(),
        }
    };

    let mut asked_catalog: Option<(String, String)> = None;
    let mut asked_model: Option<&str> = None;
    let mut asked_alias: Option<&str> = None;
    if let Some(model) = non_blank(input.model) {
        if let Some((source_id, picked)) = parse_claude_catalog_value(model) {
            asked_catalog = Some((source_id, picked));
        } else if CLAUDE_ALIASES.contains(&model) {
            asked_alias = Some(model);
        } else {
            asked_model = Some(model);
        }
    }
    // An explicit pick names the gateway: refuse it when this machine cannot
    // use that gateway.
    if let Some((asked_source_id, picked)) = asked_catalog {
        match usable(Some(asked_source_id.as_str())) {
            None => {
                let reason = snap
                    .source_of(&asked_source_id, "claude")
                    .and_then(|entry| reach(snap, machine_id, entry, "claude").err())
                    .unwrap_or("no-key");
                return ResolvedClaude {
                    target: None,
                    unavailable: Some((picked, reason)),
                    fallback: None,
                    fallback_reason: None,
                };
            }
            Some(source) => {
                let claude_model = row_for_claude_model(snap, source, &picked)
                    .map(|row| row.claude_model_string(&source.source))
                    .unwrap_or(picked);
                if claude_model.is_empty() {
                    return ResolvedClaude {
                        target: Some(gateway_default(source)),
                        unavailable: None,
                        fallback: None,
                        fallback_reason: None,
                    };
                }
                return ResolvedClaude {
                    target: Some(ClaudeTarget {
                        source,
                        claude_model,
                    }),
                    unavailable: None,
                    fallback: None,
                    fallback_reason: None,
                };
            }
        }
    }

    let last_source_id = non_blank(input.model_source_id).map(|id| {
        snap.source_of(id, "claude")
            .map(|entry| entry.source.id.as_str())
            .unwrap_or(id)
    });
    // The session's gateway is in the catalog, but cannot be used from this
    // machine just now.
    let away = last_source_id.is_some_and(|id| snap.source_of(id, "claude").is_some())
        && usable(last_source_id).is_none();
    let last_source = if away { None } else { usable(last_source_id) };
    let away_reason = || -> ReasonCode {
        last_source_id
            .and_then(|id| snap.source_of(id, "claude"))
            .map(|entry| reach(snap, machine_id, entry, "claude").err())
            .unwrap_or(Some("unreachable"))
            .unwrap_or("unreachable")
    };

    // A bare model id: the gateway that has it, the session's own first.
    if let Some(asked_model) = asked_model {
        let preferred = last_source
            .map(|s| s.source.id.as_str())
            .or(own_id.as_deref());
        let mut ordered = snap.ordered_sources(machine_id, "claude");
        ordered.sort_by_key(|entry| entry.source.id != preferred.unwrap_or_default());
        // The session was on a gateway that is out of reach: the same model
        // is looked for on this machine's own gateway only — never on a third
        // one — and the session is started on something else when even that
        // has it not.
        if away {
            ordered.retain(|entry| Some(entry.source.id.as_str()) == own_id.as_deref());
        }
        for entry in ordered {
            if reach(snap, machine_id, entry, "claude").is_err() {
                continue;
            }
            if let Some(row) = row_for_claude_model(snap, entry, asked_model) {
                return ResolvedClaude {
                    target: Some(ClaudeTarget {
                        source: entry,
                        claude_model: row.claude_model_string(&entry.source),
                    }),
                    unavailable: None,
                    fallback: None,
                    fallback_reason: away.then(away_reason),
                };
            }
        }
        // A model of the catalog that no gateway this machine can use just
        // now has is not handed over as a bare name: Claude Code would ask
        // this machine's own gateway for a model that gateway does not have.
        let reason = if away {
            Some(away_reason())
        } else {
            out_of_reach(asked_model)
        };
        if let Some(reason) = reason {
            // Picked just now: refused, as any other model this machine
            // cannot use is. Only a session that already has the model is
            // started on something else.
            if input.purpose == Purpose::Switch {
                return ResolvedClaude {
                    target: None,
                    unavailable: Some((asked_model.to_string(), reason)),
                    fallback: None,
                    fallback_reason: None,
                };
            }
            let Some(source) =
                usable(own_id.as_deref()).or_else(|| snap.default_source(machine_id, "claude"))
            else {
                return none;
            };
            let target = gateway_default(source);
            return ResolvedClaude {
                fallback_reason: Some(reason),
                fallback: None,
                unavailable: None,
                target: Some(target),
            };
        }
        // Known to Claude Code on this machine but not in the catalog: hand
        // it over as it is.
        if let Some(own) = usable(own_id.as_deref()) {
            return ResolvedClaude {
                target: Some(ClaudeTarget {
                    source: own,
                    claude_model: asked_model.to_string(),
                }),
                unavailable: None,
                fallback: None,
                fallback_reason: None,
            };
        }
        let Some(source) = snap.default_source(machine_id, "claude") else {
            return none;
        };
        let target = gateway_default(source);
        return ResolvedClaude {
            fallback: Some(target.claude_model.clone()),
            unavailable: None,
            target: Some(target),
            fallback_reason: None,
        };
    }

    // "Default", an alias, or nothing said: the session's gateway, else the
    // machine's own.
    let source = last_source.or_else(|| snap.default_source(machine_id, "claude"));
    let Some(source) = source else {
        return none;
    };
    if let Some(alias) = asked_alias.filter(|alias| *alias != "default" && *alias != "auto")
        && Some(source.source.id.as_str()) == own_id.as_deref()
        && let Some(claude) = machine.and_then(|machine| machine.claude.as_ref())
    {
        let seat_key = ALIAS_SEAT_KEYS
            .iter()
            .find(|(name, _)| name == &alias)
            .map(|(_, key)| *key);
        let seat = seat_key.and_then(|key| claude.seats.get(key).map(String::as_str));
        if let Some(seat) = seat
            && let Some(row) = row_for_claude_model(snap, source, seat)
        {
            return ResolvedClaude {
                target: Some(ClaudeTarget {
                    source,
                    claude_model: row.claude_model_string(&source.source),
                }),
                unavailable: None,
                fallback: None,
                fallback_reason: None,
            };
        }
        if let Some(seat) = seat.filter(|seat| !CLAUDE_ALIASES.contains(seat)) {
            return ResolvedClaude {
                target: Some(ClaudeTarget {
                    source,
                    claude_model: seat.to_string(),
                }),
                unavailable: None,
                fallback: None,
                fallback_reason: None,
            };
        }
    }
    let target = gateway_default(source);
    ResolvedClaude {
        fallback: if asked_alias.is_some() && !target.claude_model.is_empty() {
            Some(target.claude_model.clone())
        } else {
            None
        },
        fallback_reason: None,
        target: Some(target),
        unavailable: None,
    }
}

/// The models Claude Code is started with: the model, and every seat Claude
/// Code names on that model — the small-work seat on the gateway's fast
/// model when one is set. No address and no key: the runner adds both.
pub fn claude_launch_models(
    source: &ModelCatalogSource,
    claude_model: &str,
) -> BTreeMap<String, String> {
    let Some(claude) = source.claude.as_ref() else {
        return BTreeMap::new();
    };
    let normalized = normalize_claude_1m_suffix(claude_model);
    let with_suffix = |gateway_model: &str| -> String {
        if claude.context_1m {
            format!("{gateway_model}[1m]")
        } else {
            gateway_model.to_string()
        }
    };
    let fast = claude
        .fast_model
        .as_deref()
        .map(|fast| with_suffix(strip_claude_1m_suffix(fast)))
        .unwrap_or_else(|| normalized.clone());
    let opposite = if claude.auth_env_name == "ANTHROPIC_AUTH_TOKEN" {
        "ANTHROPIC_API_KEY"
    } else {
        "ANTHROPIC_AUTH_TOKEN"
    };
    // Blank the opposite auth var and cloud protocol selectors so keys in the
    // machine's own Claude Code settings cannot leak across gateways.
    let mut env: BTreeMap<String, String> = BTreeMap::from([
        (opposite.to_string(), String::new()),
        ("ANTHROPIC_MODEL".to_string(), normalized.clone()),
        ("CLAUDE_CODE_SUBAGENT_MODEL".to_string(), normalized.clone()),
    ]);
    for key in CLAUDE_LAUNCH_BLANK_ENV_KEYS {
        env.insert((*key).to_string(), String::new());
    }
    for (family, model) in [
        ("OPUS", normalized.as_str()),
        ("SONNET", normalized.as_str()),
        ("FABLE", normalized.as_str()),
        ("HAIKU", fast.as_str()),
    ] {
        if model.is_empty() {
            continue;
        }
        env.insert(
            format!("ANTHROPIC_DEFAULT_{family}_MODEL"),
            model.to_string(),
        );
        env.insert(
            format!("ANTHROPIC_DEFAULT_{family}_MODEL_NAME"),
            strip_claude_1m_suffix(model).to_string(),
        );
    }
    env
}

// ---------------------------------------------------------------------------
// dsh
// ---------------------------------------------------------------------------

fn dsh_protocol(entry: &SourceEntry) -> &str {
    entry.source.dsh_protocol()
}

/// What a model the gateway lists but nobody defined takes as reasoning
/// levels, where the route asks a level of every model on it: what a model
/// of the same family on that gateway was declared to take.
fn reasoning_of_family(
    snap: &Snapshot,
    entry: &SourceEntry,
    model_id: &str,
) -> Option<serde_json::Value> {
    let level = entry
        .source
        .dsh
        .as_ref()
        .and_then(|dsh| dsh.provider.as_ref())
        .and_then(|provider| provider.get("reasoning"))
        .and_then(serde_json::Value::as_str)
        .filter(|level| !level.is_empty())?;
    let family = &model_id[..model_id.rfind('-').map_or(0, |index| index + 1)];
    if family.is_empty() {
        return None;
    }
    models_of(snap, &entry.source.id, "dsh")
        .into_iter()
        .filter(|row| row.model != model_id && row.model.starts_with(family))
        .find_map(|row| {
            let efforts = row
                .dsh_model
                .as_ref()
                .and_then(|dsh| dsh.get("reasoningEfforts"));
            efforts
                .filter(|efforts| {
                    efforts
                        .as_object()
                        .is_some_and(|map| map.values().any(|wire| wire.as_str() == Some(level)))
                })
                .cloned()
        })
}

/// A model entry that always exists: the id, and the name when one is given.
fn entry_of(id: &str, name: Option<&str>) -> DshModelEntry {
    DshModelEntry {
        id: id.to_string(),
        name: name
            .map(str::trim)
            .filter(|name| !name.is_empty() && name.chars().count() <= 256)
            .map(str::to_string),
        ..Default::default()
    }
}

/// A model's definition as a plan may carry it (a value past a bound is left
/// out: no bound is better than one the runner will not take).
fn plan_model_value(value: &serde_json::Value) -> Option<DshModelEntry> {
    let id = value.get("id")?.as_str()?.trim();
    if id.is_empty() {
        return None;
    }
    let bound = |key: &str, cap: i64| -> Option<i64> {
        value
            .get(key)
            .and_then(serde_json::Value::as_i64)
            .filter(|number| *number > 0 && *number <= cap)
    };
    let text = |key: &str, max: usize| -> Option<String> {
        value
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty() && text.chars().count() <= max)
            .map(str::to_string)
    };
    // What the model takes, as the machine's own definition of it says.
    let input_modalities = value
        .get("inputModalities")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|modality| !modality.is_empty() && modality.chars().count() <= 32)
                .take(8)
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|modalities| !modalities.is_empty());
    Some(DshModelEntry {
        context_window: bound("contextWindow", 100_000_000),
        max_tokens: bound("maxTokens", 10_000_000),
        description: text("description", 512),
        image_pixel_budget: bound("imagePixelBudget", i64::MAX),
        image_max_bytes: bound("imageMaxBytes", i64::MAX),
        system_prompt_update: text("systemPromptUpdate", 64),
        tool_update: text("toolUpdate", 64),
        input_modalities,
        ..entry_of(id, value.get("name").and_then(serde_json::Value::as_str))
    })
}

/// A gateway as a route of the catalog: spoken to with its protocol, with
/// what the route that filed it said besides, and each model as that route
/// defined it.
fn catalog_route<'a>(
    snap: &'a Snapshot,
    entry: &'a SourceEntry,
    machine_id: &str,
    current: Option<&str>,
    route_name: Option<&str>,
) -> DshRoute {
    let rows = models_of(snap, &entry.source.id, "dsh");
    let kept: HashSet<&str> = within_limit(
        &rows,
        |row| Some(row.model.as_str()) == current,
        |row| row.shown_in_picker,
        LIMIT_ROUTE_MODELS,
    )
    .into_iter()
    .map(|row| row.model.as_str())
    .collect();
    let mut raw_models = BTreeMap::new();
    for row in &rows {
        if !kept.contains(row.model.as_str()) {
            continue;
        }
        match &row.dsh_model {
            Some(definition) => {
                raw_models.insert(row.model.clone(), definition.clone());
            }
            None => {
                // A model nobody defined, on a route that asks a reasoning
                // level of every model: written as its family on this gateway
                // is.
                if let Some(efforts) = reasoning_of_family(snap, entry, &row.model) {
                    let mut definition = serde_json::Map::new();
                    definition.insert("id".into(), row.model.clone().into());
                    if let Some(name) = &row.name {
                        definition.insert("name".into(), name.clone().into());
                    }
                    definition.insert("reasoningEfforts".into(), efforts);
                    raw_models.insert(row.model.clone(), serde_json::Value::Object(definition));
                }
            }
        }
    }
    let source = &entry.source;
    DshRoute {
        route: route_name
            .map(str::to_string)
            .unwrap_or_else(|| catalog_route_name(&source.id)),
        display_name: source.name.clone(),
        source_id: source.id.clone(),
        base_url: source.base_url.clone(),
        api_key_env: catalog_key_env_name(&source.id),
        api: (dsh_protocol(entry) != DSH_DEFAULT_PROTOCOL).then(|| dsh_protocol(entry).to_string()),
        provider: source
            .dsh
            .as_ref()
            .and_then(|dsh| dsh.provider.clone())
            .filter(|provider| provider.as_object().is_some_and(|map| !map.is_empty())),
        models: rows
            .iter()
            .filter(|row| kept.contains(row.model.as_str()))
            .map(|row| entry_of(&row.model, row.name.as_deref()))
            .collect(),
        raw_models: (!raw_models.is_empty()).then_some(raw_models),
        key_here: matches!(reach(snap, machine_id, entry, "dsh"), Ok(Reach::Direct)),
    }
}

/// The fixed route of a machine whose own dsh routes another tool wrote,
/// pointed at the relay: the models of every gateway the machine reaches
/// through the hub and that speaks the Anthropic protocol. A model id two
/// gateways share is listed once, from the first of them.
fn fixed_route(
    snap: &Snapshot,
    machine_id: &str,
    current: Option<(&str, &str)>,
) -> Option<DshFixedRoute> {
    let machine = snap.machine(machine_id)?.dsh.as_ref()?;
    if machine.status != "routes" || machine.own_llm_config.is_none() {
        return None;
    }
    let own_routes: HashSet<&str> = machine
        .own_routes
        .iter()
        .filter_map(|route| route.source_id.as_deref())
        .collect();
    let mut candidates: Vec<(&SourceEntry, &ModelCatalogModel)> = Vec::new();
    for entry in snap.ordered_sources(machine_id, "dsh") {
        if entry.source.dsh.is_none() || own_routes.contains(entry.source.id.as_str()) {
            continue;
        }
        let behind = Some(entry.source.id.as_str()) == machine.own_source_id.as_deref();
        // What the machine holds a key for is under the route only when it is
        // the gateway behind the route itself; and only through the relay.
        let via_hub = matches!(reach(snap, machine_id, entry, "dsh"), Ok(Reach::Relay));
        if !via_hub || (!behind && dsh_protocol(entry) != DSH_DEFAULT_PROTOCOL) {
            continue;
        }
        for row in models_of(snap, &entry.source.id, "dsh") {
            candidates.push((entry, row));
        }
    }
    let mut models: Vec<DshFixedModel> = Vec::new();
    let mut listed: HashSet<&str> = HashSet::new();
    for pass in [true, false] {
        for (entry, row) in &candidates {
            if listed.contains(row.model.as_str()) || row.shown_in_picker != pass {
                continue;
            }
            listed.insert(row.model.as_str());
            models.push(DshFixedModel {
                source_id: entry.source.id.clone(),
                model: entry_of(&row.model, row.name.as_deref()),
            });
        }
    }
    let kept = within_limit(
        &models,
        |entry| {
            Some(entry.model.id.as_str()) == current.map(|(_, model)| model)
                && current.is_some_and(|(source, _)| source.is_empty() || source == entry.source_id)
        },
        |_| true,
        LIMIT_FIXED_MODELS,
    );
    (!kept.is_empty()).then(|| DshFixedRoute {
        original: machine.own_llm_config.clone().unwrap_or_default(),
        base_url: String::new(),
        api_key_env: "BERRY_DSH_KEY_FIXED".to_string(),
        models: kept,
    })
}

/// What the machine's own dsh route lists: every model the catalog holds for
/// its gateway, each with what the machine's own configuration says about it.
fn dsh_own_route(snap: &Snapshot, machine_id: &str, current: Option<&str>) -> Option<DshOwnRoute> {
    let machine = snap.machine(machine_id)?.dsh.as_ref()?;
    let own_id = own_source_id(Some(snap.machine(machine_id)?), "dsh")?;
    let own_llm_config = machine.own_llm_config.clone()?;
    let own: BTreeMap<&str, &serde_json::Value> = machine
        .own_models
        .iter()
        .filter_map(|entry| Some((entry.get("id")?.as_str()?, entry)))
        .collect();
    let rows = models_of(snap, &own_id, "dsh");
    Some(DshOwnRoute {
        config: own_llm_config,
        models: within_limit(
            &rows,
            |model| Some(model.model.as_str()) == current,
            |model| model.shown_in_picker,
            LIMIT_ROUTE_MODELS,
        )
        .into_iter()
        .map(|model| {
            own.get(model.model.as_str())
                .and_then(|definition| plan_model_value(definition))
                .unwrap_or_else(|| entry_of(&model.model, model.name.as_deref()))
        })
        .collect(),
    })
}

/// What a session starts on when the fixed route is pointed and no model was
/// chosen: the model the machine's own dsh starts on when the route lists it,
/// else the first ticked model, else the first.
fn first_fixed_model<'a>(
    fixed: &'a DshFixedRoute,
    default_model_id: Option<&str>,
) -> &'a DshFixedModel {
    fixed
        .models
        .iter()
        .find(|entry| Some(entry.model.id.as_str()) == default_model_id)
        .or_else(|| fixed.models.first())
        .expect("a fixed route has models")
}

/// The machine's own routes, written back beside the catalog's: each as the
/// machine has it, with the models the session lists on it.
fn own_route_rows(
    snap: &Snapshot,
    machine_id: &str,
    session_model: Option<&str>,
) -> Vec<DshOwnRouteRow> {
    let Some(machine) = snap
        .machine(machine_id)
        .and_then(|machine| machine.dsh.as_ref())
    else {
        return Vec::new();
    };
    let session = non_blank(session_model).and_then(parse_dsh_model_value);
    let on_this_route = |route_id: &str, model_id: &str| -> bool {
        session
            .as_ref()
            .is_some_and(|(route, model)| route == route_id && model == model_id)
    };
    let mut rows = Vec::new();
    for route in &machine.own_routes {
        let Some(config) = &route.config else {
            continue;
        };
        let mut written = config.clone();
        // As the machine has it, with the address the route's protocol asks for.
        let readdressed = written
            .get("baseURL")
            .and_then(serde_json::Value::as_str)
            .map(|base| {
                let api = written.get("api").and_then(serde_json::Value::as_str);
                berry_protocol::dsh_route_address(base, api)
            });
        if let Some(address) = readdressed
            && let Some(object) = written.as_object_mut()
        {
            object.insert("baseURL".into(), address.into());
        }
        let defined: BTreeMap<&str, &serde_json::Value> = config
            .get("models")
            .and_then(serde_json::Value::as_array)
            .map(|models| {
                models
                    .iter()
                    .filter_map(|model| Some((model.get("id")?.as_str()?, model)))
                    .collect()
            })
            .unwrap_or_default();
        let mut listed: Vec<DshOwnRouteModel> = Vec::new();
        for model in &route.models {
            let ticked = route
                .source_id
                .as_deref()
                .and_then(|source| snap.source_of(source, "dsh"))
                .is_some_and(|entry| {
                    models_of(snap, &entry.source.id, "dsh").iter().any(|row| {
                        row.model == model.id
                            && (row.shown_in_picker || on_this_route(&route.route_id, &row.model))
                    })
                });
            if !ticked && !on_this_route(&route.route_id, &model.id) && route.source_id.is_some() {
                continue;
            }
            let definition = defined.get(model.id.as_str()).copied();
            let base = serde_json::json!({"id": model.id, "name": model.name});
            let entry = definition
                .and_then(plan_model_value)
                .or_else(|| plan_model_value(&base))
                .unwrap_or(DshModelEntry {
                    id: model.id.clone(),
                    name: model.name.clone(),
                    ..Default::default()
                });
            listed.push(DshOwnRouteModel {
                model: entry,
                raw: definition.cloned(),
            });
        }
        if let Some(source) = route.source_id.as_deref()
            && let Some(entry) = snap.source_of(source, "dsh")
        {
            for row in models_of(snap, &entry.source.id, "dsh") {
                if route.models.iter().any(|model| model.id == row.model) {
                    continue;
                }
                if !row.shown_in_picker && !on_this_route(&route.route_id, &row.model) {
                    continue;
                }
                let definition = row.dsh_model.as_ref().filter(|dsh| {
                    dsh.get("id").and_then(serde_json::Value::as_str) == Some(row.model.as_str())
                });
                let efforts = if definition.is_none() {
                    reasoning_of_family(snap, entry, &row.model)
                } else {
                    None
                };
                let raw = definition.cloned().or_else(|| {
                    efforts.map(|efforts| {
                        serde_json::json!({"id": row.model, "name": row.name, "reasoningEfforts": efforts})
                    })
                });
                let entry = definition
                    .and_then(plan_model_value)
                    .unwrap_or(DshModelEntry {
                        id: row.model.clone(),
                        name: row.name.clone().filter(|name| !name.trim().is_empty()),
                        ..Default::default()
                    });
                listed.push(DshOwnRouteModel { model: entry, raw });
            }
        }
        rows.push(DshOwnRouteRow {
            route: route.route_id.clone(),
            config: written,
            models: within_limit(
                &listed,
                |entry| on_this_route(&route.route_id, &entry.model.id),
                |_| true,
                LIMIT_ROUTE_MODELS,
            ),
        });
    }
    rows
}

fn parse_model_value(value: Option<&str>) -> Option<(String, String)> {
    non_blank(value).and_then(parse_dsh_model_value)
}

/// The gateway a dsh picker value names, as the catalog names it now, and
/// the name the value gives it.
fn catalog_route_of<'a>(
    snap: &'a Snapshot,
    value: Option<&str>,
) -> Option<(&'a SourceEntry, String, String)> {
    let (route, model_id) = parse_model_value(value)?;
    let source_id = source_id_of_catalog_route(&route)?;
    let entry = snap.source_of(&source_id, "dsh")?;
    entry.source.dsh.as_ref()?;
    Some((entry, route, model_id))
}

/// The plan for a session on `machine`.
pub fn build_model_launch_plan(snap: &Snapshot, input: &PlanInput) -> CatalogPlan {
    if is_off(snap) {
        return CatalogPlan::default();
    }
    if input.agent == "codex" {
        return super::codex_plan::codex_plan(snap, input);
    }
    if !is_active_for(input.machine, input.agent) {
        return CatalogPlan::default();
    }
    if input.agent == "claude" {
        return claude_plan(snap, input);
    }
    if input.agent == "dsh" {
        return dsh_plan(snap, input);
    }
    CatalogPlan::default()
}

fn claude_plan(snap: &Snapshot, input: &PlanInput) -> CatalogPlan {
    let resolved = resolve_claude_target(snap, input);
    let mut plan = CatalogPlan::default();
    if let Some((model, reason)) = resolved.unavailable {
        plan.unavailable = Some((model, reason));
        return plan;
    }
    let Some(target) = resolved.target else {
        return plan;
    };
    let env = claude_launch_models(&target.source.source, &target.claude_model);
    let how = reach(snap, input.machine_id, target.source, "claude").ok();
    plan.source_id = Some(target.source_id().to_string());
    if env.is_empty() || target.claude_model.is_empty() {
        return plan;
    }
    plan.model = Some(target.claude_model.clone());
    plan.launch = Some(ModelLaunchPlan {
        catalog_revision: snap.revision,
        model: Some(target.claude_model.clone()),
        claude: Some(ClaudeLaunch {
            source_id: target.source_id().to_string(),
            base_url: target.source.source.base_url.clone(),
            model: target.claude_model.clone(),
            env,
            key_here: how != Some(Reach::Relay),
        }),
        dsh: None,
        codex: None,
    });
    if how == Some(Reach::Relay) {
        plan.relay_sources = vec![format!("claude:{}", target.source_id())];
    }
    if resolved.fallback.is_some() || resolved.fallback_reason.is_some() {
        plan.fallback = Some((
            input.model.unwrap_or_default().to_string(),
            target.claude_model.clone(),
            resolved.fallback_reason,
        ));
    }
    // "Default" stays default: Claude Code takes the model from the seats.
    let stored = non_blank(input.model);
    if stored.is_none() || matches!(stored, Some("default" | "auto")) {
        plan.model = input.model.map(str::to_string);
    }
    plan
}

fn dsh_plan(snap: &Snapshot, input: &PlanInput) -> CatalogPlan {
    let machine_id = input.machine_id;
    let machine_dsh = input.machine.and_then(|machine| machine.dsh.as_ref());
    let own_id = own_source_id(input.machine, "dsh");
    let parsed = parse_model_value(input.model);
    let current_model_id = parsed
        .as_ref()
        .filter(|(route, _)| source_id_of_catalog_route(route).is_some() || route == DSH_OWN_ROUTE)
        .map(|(_, model)| model.as_str());
    let session_route = catalog_route_of(snap, input.model);
    let own = (machine_dsh.is_some_and(|dsh| dsh.status == "managed"))
        .then(|| {
            dsh_own_route(
                snap,
                machine_id,
                parsed
                    .as_ref()
                    .filter(|(route, _)| route == DSH_OWN_ROUTE)
                    .map(|(_, model)| model.as_str()),
            )
        })
        .flatten();
    let own_gateways = held_here(input.machine, "dsh");
    let machine_own_routes = machine_dsh
        .filter(|dsh| dsh.status == "routes")
        .map(|dsh| dsh.own_routes.as_slice())
        .unwrap_or(&[]);
    let beside = machine_dsh.is_some_and(|dsh| dsh.status == "routes")
        && machine_own_routes
            .iter()
            .all(|route| route.config.is_some());

    let fixed = fixed_route(
        snap,
        machine_id,
        parsed
            .as_ref()
            .filter(|(route, _)| route == DSH_OWN_ROUTE)
            .map(|(_, model)| (input.model_source_id.unwrap_or_default(), model.as_str())),
    );
    let mut routes: Vec<DshRoute> = Vec::new();
    if machine_dsh.is_none_or(|dsh| dsh.status != "routes") {
        for entry in &snap.sources {
            if entry.source.dsh.is_none() || own_gateways.contains(&entry.source.id) {
                continue;
            }
            if reach(snap, machine_id, entry, "dsh").is_err() {
                continue;
            }
            // The session's own route goes by the name the session gives it:
            // one the gateway had before is kept, as dsh looks the provider
            // of the session's model up by that name to resume the session.
            let name = session_route
                .as_ref()
                .filter(|(entry2, _, _)| entry2.source.id == entry.source.id)
                .map(|(_, route, _)| route.as_str());
            routes.push(catalog_route(
                snap,
                entry,
                machine_id,
                current_model_id,
                name,
            ));
        }
    } else {
        // A session that names a route of the catalog keeps that one, mounted
        // under the name it names: dsh looks the provider of the session's
        // model up by that name when it resumes the session — without it the
        // session would not open. The same for the model a switch leaves.
        let mut mounted: Vec<DshRoute> = Vec::new();
        /// Mount a route unless one of that name is mounted already.
        fn mount_into(mounted: &mut Vec<DshRoute>, route: DshRoute) {
            if !mounted.iter().any(|existing| existing.route == route.route) {
                mounted.push(route);
            }
        }
        for value in [input.model, input.was_model] {
            if let Some((entry, route, model_id)) = catalog_route_of(snap, value) {
                mount_into(
                    &mut mounted,
                    catalog_route(
                        snap,
                        entry,
                        machine_id,
                        Some(model_id.as_str()),
                        Some(route.as_str()),
                    ),
                );
            }
        }
        if beside {
            // Every other gateway the machine reaches through the hub that is
            // not one of its own routes and not under the pointed fixed route.
            for entry in &snap.sources {
                if entry.source.dsh.is_none() || own_gateways.contains(&entry.source.id) {
                    continue;
                }
                if mounted
                    .iter()
                    .any(|route| route.source_id == entry.source.id)
                {
                    continue;
                }
                if fixed.as_ref().is_some_and(|fixed| {
                    fixed
                        .models
                        .iter()
                        .any(|model| model.source_id == entry.source.id)
                }) {
                    continue;
                }
                if reach(snap, machine_id, entry, "dsh").is_err() {
                    continue;
                }
                mount_into(
                    &mut mounted,
                    catalog_route(snap, entry, machine_id, current_model_id, None),
                );
            }
        }
        // Every name a mounted gateway had before, mounted under that name
        // too, so that a session names each gateway by the name it gives it.
        for route in mounted.clone() {
            let Some(entry) = snap.source_of(&route.source_id, "dsh") else {
                continue;
            };
            for former in &entry.source.dsh_former_ids {
                let name = catalog_route_name(former);
                if mounted.iter().any(|existing| existing.route == name) {
                    continue;
                }
                mount_into(
                    &mut mounted,
                    catalog_route(
                        snap,
                        entry,
                        machine_id,
                        current_model_id,
                        Some(name.as_str()),
                    ),
                );
            }
        }
        routes = mounted;
    }
    routes = within_limit(
        &routes,
        |route| Some(route.route.as_str()) == parsed.as_ref().map(|(route, _)| route.as_str()),
        |route| {
            snap.source_of(&route.source_id, "dsh")
                .is_some_and(|entry| {
                    models_of(snap, &entry.source.id, "dsh").iter().any(|row| {
                        row.shown_in_picker
                            && route.models.iter().any(|model| model.id == row.model)
                    })
                })
        },
        LIMIT_ROUTES,
    );
    let mut elsewhere: Vec<String> = Vec::new();
    for source_id in routes
        .iter()
        .filter(|route| !route.key_here)
        .map(|route| route.source_id.as_str())
        .chain(
            fixed
                .iter()
                .flat_map(|fixed| fixed.models.iter().map(|model| model.source_id.as_str())),
        )
    {
        if !elsewhere.iter().any(|existing| existing == source_id) {
            elsewhere.push(source_id.to_string());
        }
    }
    let mut fixed = fixed;
    if elsewhere.len() > LIMIT_RELAY_SOURCES
        && let Some(full) = fixed.as_mut()
    {
        let fits: HashSet<&str> = elsewhere[..LIMIT_RELAY_SOURCES]
            .iter()
            .map(String::as_str)
            .collect();
        full.models
            .retain(|model| fits.contains(model.source_id.as_str()));
        elsewhere.clear();
        for source_id in routes
            .iter()
            .filter(|route| !route.key_here)
            .map(|route| route.source_id.as_str())
            .chain(full.models.iter().map(|model| model.source_id.as_str()))
        {
            if !elsewhere.iter().any(|existing| existing == source_id) {
                elsewhere.push(source_id.to_string());
            }
        }
    }
    let own_route_rows = if beside {
        own_route_rows(snap, machine_id, input.model)
    } else {
        Vec::new()
    };
    let dsh_launch =
        (own.is_some() || !routes.is_empty() || fixed.is_some() || !own_route_rows.is_empty())
            .then(|| DshLaunch {
                own,
                fixed: fixed.clone(),
                routes: routes.clone(),
                own_routes: own_route_rows.clone(),
            });

    let mut plan = CatalogPlan {
        launch: dsh_launch.map(|dsh| ModelLaunchPlan {
            catalog_revision: snap.revision,
            model: None,
            claude: None,
            dsh: Some(dsh),
            codex: None,
        }),
        relay_sources: elsewhere
            .iter()
            .map(|source| format!("dsh:{source}"))
            .collect(),
        source_id: None,
        model: None,
        unavailable: None,
        fallback: None,
        target_unavailable: None,
    };
    let dsh_value = |route: &str, model: &str| Some(dsh_model_value(route, model));

    // (a) A route of the catalog.
    if let Some((route, model_id)) = &parsed
        && let Some(source_id) = source_id_of_catalog_route(route)
    {
        let entry = snap.source_of(&source_id, "dsh");
        let access = entry
            .map(|entry| reach(snap, machine_id, entry, "dsh"))
            .unwrap_or(Err("no-key"));
        let source_id = entry
            .map(|entry| entry.source.id.clone())
            .unwrap_or(source_id);
        let on_fixed = fixed.as_ref().is_some_and(|fixed| {
            fixed
                .models
                .iter()
                .any(|model| model.source_id == source_id && model.model.id == *model_id)
        });
        let mounted: Vec<&DshRoute> = routes
            .iter()
            .filter(|route| route.source_id == source_id)
            .collect();
        if !mounted.is_empty() {
            plan.source_id = Some(source_id.clone());
            if machine_dsh.is_some_and(|dsh| dsh.status == "routes") {
                if on_fixed && access.is_ok() {
                    // The model is under the pointed fixed route too: the
                    // session goes on with the same model, named the way this
                    // machine reaches it.
                    plan.model = dsh_value(DSH_OWN_ROUTE, model_id);
                } else if let Err(reason) = access {
                    if input.purpose == Purpose::Switch {
                        plan.unavailable = Some((model_id.clone(), reason));
                        return CatalogPlan {
                            unavailable: plan.unavailable,
                            ..CatalogPlan::default()
                        };
                    }
                    plan.target_unavailable = Some((model_id.clone(), reason));
                } else if !mounted.iter().any(|mounted| mounted.route == *route) {
                    // The gateway's route is mounted under another name than
                    // the value gives: the model goes on under the name the
                    // plan mounts it by.
                    if let Some(instead) = mounted
                        .iter()
                        .find(|mounted| mounted.models.iter().any(|model| model.id == *model_id))
                    {
                        plan.model = dsh_value(&instead.route, model_id);
                    } else if input.purpose == Purpose::Switch {
                        return CatalogPlan {
                            unavailable: Some((model_id.clone(), "not-mounted")),
                            ..CatalogPlan::default()
                        };
                    } else {
                        let first = fixed.as_ref().map(|fixed| {
                            first_fixed_model(
                                fixed,
                                machine_dsh.and_then(|dsh| dsh.default_model_id.as_deref()),
                            )
                        });
                        plan.model = first
                            .map(|first| dsh_value(DSH_OWN_ROUTE, &first.model.id))
                            .unwrap_or(None);
                        plan.source_id = first
                            .map(|first| first.source_id.clone())
                            .or(own_id.clone());
                        plan.fallback = Some((
                            input.model.unwrap_or_default().to_string(),
                            plan.model.clone().unwrap_or_default(),
                            Some("not-mounted"),
                        ));
                        return plan;
                    }
                }
            }
        } else if input.purpose == Purpose::Switch {
            // Picked just now, and the gateway is not mounted on this machine:
            // refuse the pick, never run something else.
            let reason = match access {
                Ok(_) => "not-mounted",
                Err(reason) => reason,
            };
            return CatalogPlan {
                unavailable: Some((model_id.clone(), reason)),
                ..CatalogPlan::default()
            };
        } else {
            // The gateway is not in the catalog any more: the model is looked
            // for where the gateway went — by its id, on one other mounted
            // route and no other.
            let elsewhere: Vec<&DshRoute> = routes
                .iter()
                .filter(|route| route.models.iter().any(|model| model.id == *model_id))
                .collect();
            if elsewhere.len() == 1 {
                plan.model = dsh_value(&elsewhere[0].route, model_id);
                plan.source_id = Some(elsewhere[0].source_id.clone());
            } else {
                plan.source_id = own_id.clone();
                plan.model = None;
                plan.fallback = Some((
                    input.model.unwrap_or_default().to_string(),
                    String::new(),
                    Some(access.err().unwrap_or("not-mounted")),
                ));
            }
        }
        return plan;
    }
    // (b) A model of one of the machine's own dsh routes: dsh runs it as it is.
    if let Some((route, model_id)) = &parsed
        && let Some(own_route) = machine_own_routes.iter().find(|own| own.route_id == *route)
    {
        if let Some(written) = own_route_rows
            .iter()
            .find(|row| row.route == own_route.route_id)
            && !written
                .models
                .iter()
                .any(|model| model.model.id == *model_id)
        {
            if input.purpose == Purpose::Switch {
                return CatalogPlan {
                    unavailable: Some((model_id.clone(), "not-mounted")),
                    ..CatalogPlan::default()
                };
            }
            plan.source_id = own_id.clone();
            plan.fallback = Some((
                input.model.unwrap_or_default().to_string(),
                String::new(),
                Some("not-mounted"),
            ));
            return plan;
        }
        plan.source_id = own_route.source_id.clone();
        return plan;
    }
    // (c) The fixed route.
    if let Some((route, model_id)) = &parsed
        && route == DSH_OWN_ROUTE
    {
        if let Some(fixed) = &fixed {
            if let Some(hit) = fixed
                .models
                .iter()
                .find(|model| model.model.id == *model_id)
            {
                let access = snap
                    .source_of(&hit.source_id, "dsh")
                    .map(|entry| reach(snap, machine_id, entry, "dsh"))
                    .unwrap_or(Err("no-key"));
                if let Err(reason) = access {
                    if input.purpose == Purpose::Switch {
                        return CatalogPlan {
                            unavailable: Some((model_id.clone(), reason)),
                            ..CatalogPlan::default()
                        };
                    }
                    plan.target_unavailable = Some((model_id.clone(), reason));
                }
                plan.source_id = Some(hit.source_id.clone());
                return plan;
            }
            if input.purpose == Purpose::Switch {
                return CatalogPlan {
                    unavailable: Some((model_id.clone(), "not-mounted")),
                    ..CatalogPlan::default()
                };
            }
            // A model of the route as the machine itself has it: in a session
            // of the hub's that route leads elsewhere now, so the session
            // starts on one of its models instead.
            let first = first_fixed_model(
                fixed,
                machine_dsh.and_then(|dsh| dsh.default_model_id.as_deref()),
            );
            plan.model = dsh_value(DSH_OWN_ROUTE, &first.model.id);
            plan.source_id = Some(first.source_id.clone());
            plan.fallback = Some((
                input.model.unwrap_or_default().to_string(),
                plan.model.clone().unwrap_or_default(),
                None,
            ));
            return plan;
        }
        // The fixed route is the machine's own: a model on it is the machine's
        // choice.
        let own_fixed = machine_dsh
            .filter(|dsh| dsh.status == "routes")
            .and_then(|dsh| dsh.own_source_id.clone());
        if own_id.is_some() || own_fixed.is_some() {
            plan.source_id = own_id.clone().or(own_fixed);
            return plan;
        }
        // A machine with no dsh setup of its own: the session starts on the
        // same model on a gateway of the catalog, when one has it.
        if machine_dsh.is_none_or(|dsh| dsh.status != "routes")
            && let Some(route) = routes
                .iter()
                .find(|route| route.models.iter().any(|model| model.id == *model_id))
        {
            plan.model = dsh_value(&route.route, model_id);
            plan.source_id = Some(route.source_id.clone());
        }
        return plan;
    }
    // (d) No model yet.
    if parsed.is_none()
        && let Some(fixed) = &fixed
    {
        let first = first_fixed_model(
            fixed,
            machine_dsh.and_then(|dsh| dsh.default_model_id.as_deref()),
        );
        plan.model = dsh_value(DSH_OWN_ROUTE, &first.model.id);
        plan.source_id = Some(first.source_id.clone());
        return plan;
    }
    if parsed.is_none() && own_id.is_none() && machine_dsh.is_none_or(|dsh| dsh.status != "routes")
    {
        // A machine with no dsh setup of its own: start on a gateway of the
        // catalog that has a model.
        for entry in snap.ordered_sources(machine_id, "dsh") {
            if reach(snap, machine_id, entry, "dsh").is_err() {
                continue;
            }
            if let Some(row) = default_row(snap, entry, "dsh", None) {
                plan.model = dsh_value(&catalog_route_name(&entry.source.id), &row.model);
                plan.source_id = Some(entry.source.id.clone());
                break;
            }
        }
    }
    if own_id.is_some() && parsed.is_none() {
        plan.source_id = own_id;
    }
    plan
}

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

pub(crate) fn efforts_of(model: &ModelCatalogModel) -> Vec<String> {
    model
        .dsh_model
        .as_ref()
        .and_then(|dsh| dsh.get("reasoningEfforts"))
        .and_then(serde_json::Value::as_object)
        .map(|efforts| efforts.keys().cloned().collect())
        .unwrap_or_default()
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
                rows.push(row(
                    dsh_model_value(&route.route_id, &model.id),
                    catalog_row
                        .map(|row| row.dsh_label())
                        .unwrap_or_else(|| model.name.clone().unwrap_or_else(|| model.id.clone())),
                    entry,
                    true,
                    None,
                    is_current,
                    catalog_row.map(efforts_of).unwrap_or_default(),
                ));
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
            let is_catalog_name = route.route == catalog_route_name(&entry.source.id);
            for model in &entry_models(snap, &route.source_id) {
                let is_current =
                    is_current(Some(&entry.source.id), &model.model, Some(&route.route));
                if !model.shown_in_picker && !is_current && is_catalog_name {
                    continue;
                }
                if !is_catalog_name && !is_current {
                    // A former name: listed only for the session that names it.
                    continue;
                }
                if rows
                    .iter()
                    .any(|existing| existing.value == dsh_model_value(&route.route, &model.model))
                {
                    continue;
                }
                let access = reach(snap, machine_id, entry, "dsh");
                rows.push(row(
                    dsh_model_value(&route.route, &model.model),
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

fn entry_models<'a>(snap: &'a Snapshot, source_id: &str) -> Vec<&'a ModelCatalogModel> {
    models_of(snap, source_id, "dsh")
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{
        CatalogSourceClaude, CatalogSourceDsh, MachineClaude, MachineDsh, MachineDshRoute,
    };
    use berry_store::CatalogMachineRow;
    use serde_json::json;
    use std::sync::Arc;

    fn source(
        id: &str,
        base_url: &str,
        agents: &[&str],
        context_1m: bool,
        key: bool,
    ) -> SourceEntry {
        SourceEntry {
            source: ModelCatalogSource {
                id: id.into(),
                name: format!("gw {id}"),
                base_url: base_url.into(),
                claude: agents.contains(&"claude").then(|| CatalogSourceClaude {
                    auth_env_name: "ANTHROPIC_AUTH_TOKEN".into(),
                    fast_model: Some("glm-5.3-flash".into()),
                    context_1m,
                    ..Default::default()
                }),
                dsh: agents.contains(&"dsh").then(CatalogSourceDsh::default),
                has_key: key,
                ..Default::default()
            },
            sealed_key: key.then(|| Arc::new(vec![1u8])),
            created_at: 0,
        }
    }

    fn model(source_id: &str, model_id: &str, agents: &[&str], shown: bool) -> ModelCatalogModel {
        ModelCatalogModel {
            id: format!("m_{source_id}_{model_id}"),
            source_id: source_id.into(),
            model: model_id.into(),
            agents: agents.iter().map(|a| (*a).to_string()).collect(),
            shown_in_picker: shown,
            dsh_model: Some(json!({"id": model_id, "name": format!("{model_id} name")})),
            ..Default::default()
        }
    }

    fn machine(machine_id: &str, claude: MachineClaude, dsh: MachineDsh) -> CatalogMachineRow {
        CatalogMachineRow {
            machine_id: machine_id.into(),
            record: ModelCatalogMachine {
                name: machine_id.into(),
                collected_at: 1,
                claude: Some(claude),
                dsh: Some(dsh),
                ..Default::default()
            },
            updated_at: 0,
        }
    }

    fn claude_status(own: &str) -> MachineClaude {
        MachineClaude {
            status: "managed".into(),
            own_source_id: Some(own.into()),
            seats: BTreeMap::from([(
                "ANTHROPIC_SMALL_FAST_MODEL".to_string(),
                "glm-5.3-flash".to_string(),
            )]),
            ..Default::default()
        }
    }

    /// A machine whose dsh the catalog fills: its gateway behind the fixed
    /// route.
    fn managed_machine() -> CatalogMachineRow {
        machine(
            "mac",
            claude_status("src_aaaaaaaa"),
            MachineDsh {
                status: "managed".into(),
                own_source_id: Some("src_aaaaaaaa".into()),
                default_model_id: Some("glm-5.4".into()),
                own_llm_config: Some(json!({
                    "baseURL": "https://home.example.com",
                    "apiKeyEnv": "HOME_KEY",
                    "models": [{"id": "glm-5.4", "maxTokens": 131072}]
                })),
                ..Default::default()
            },
        )
    }

    /// A machine whose own dsh routes another tool wrote (this Mac's shape).
    fn routes_machine() -> CatalogMachineRow {
        machine(
            "mac",
            claude_status("src_aaaaaaaa"),
            MachineDsh {
                status: "routes".into(),
                own_source_id: Some("src_aaaaaaaa".into()),
                default_model_id: Some("glm-5.4".into()),
                own_llm_config: Some(json!({
                    "baseURL": "https://home.example.com",
                    "apiKeyEnv": "HOME_KEY",
                    "models": [{"id": "glm-5.4"}]
                })),
                own_routes: vec![MachineDshRoute {
                    route_id: "super".into(),
                    display_name: "super".into(),
                    source_id: Some("src_cccccccc".into()),
                    models: vec![DshModelEntry {
                        id: "glm-5.4".into(),
                        ..Default::default()
                    }],
                    config: Some(json!({
                        "displayName": "super",
                        "apiKeyEnv": "SUPER_KEY",
                        "api": "anthropic-messages",
                        "baseURL": "https://super.example.com/v1",
                        "models": [{"id": "glm-5.4", "name": "GLM 5.4", "maxTokens": 65536}]
                    })),
                    ..Default::default()
                }],
                ..Default::default()
            },
        )
    }

    fn snapshot(
        sources: Vec<SourceEntry>,
        models: Vec<ModelCatalogModel>,
        machines: Vec<CatalogMachineRow>,
    ) -> Snapshot {
        Snapshot {
            revision: 3,
            updated_at: 0,
            disabled: false,
            broken: None,
            forgotten: Vec::new(),
            sources,
            models,
            machines,
        }
    }

    fn input<'a>(
        machine: Option<&'a ModelCatalogMachine>,
        agent: &'a str,
        model: Option<&'a str>,
    ) -> PlanInput<'a> {
        PlanInput {
            machine_id: "mac",
            machine,
            agent,
            model,
            model_source_id: None,
            purpose: Purpose::Spawn,
            was_model: None,
        }
    }

    fn claude_catalog() -> Snapshot {
        snapshot(
            vec![
                source(
                    "src_aaaaaaaa",
                    "https://home.example.com",
                    &["claude", "dsh"],
                    true,
                    true,
                ),
                source(
                    "src_bbbbbbbb",
                    "https://work.example.com",
                    &["claude"],
                    false,
                    false,
                ),
            ],
            vec![
                model("src_aaaaaaaa", "glm-5.4", &["claude", "dsh"], true),
                model("src_aaaaaaaa", "deepseek-v4-flash", &["claude"], true),
                model("src_bbbbbbbb", "glm-5.4", &["claude"], true),
            ],
            vec![managed_machine()],
        )
    }

    #[test]
    fn a_claude_pick_names_its_gateway_and_uses_the_machines_own_key_directly() {
        let snap = claude_catalog();
        let machine = snap.machine("mac");
        let plan = build_model_launch_plan(
            &snap,
            &input(machine, "claude", Some("src_aaaaaaaa:glm-5.4[1m]")),
        );
        assert!(plan.unavailable.is_none(), "{:?}", plan.unavailable);
        assert_eq!(plan.source_id.as_deref(), Some("src_aaaaaaaa"));
        assert_eq!(plan.model.as_deref(), Some("glm-5.4[1m]"));
        let claude = plan.launch.as_ref().unwrap().claude.as_ref().unwrap();
        assert_eq!(claude.base_url, "https://home.example.com");
        assert!(
            claude.key_here,
            "the machine already holds this gateway's key"
        );
        assert!(plan.relay_sources.is_empty());
        // Seats: the model on every seat, the gateway's fast model on the
        // small-work one; the opposite auth var and cloud selectors blanked.
        assert_eq!(claude.env["ANTHROPIC_MODEL"], "glm-5.4[1m]");
        assert_eq!(claude.env["CLAUDE_CODE_SUBAGENT_MODEL"], "glm-5.4[1m]");
        assert_eq!(claude.env["ANTHROPIC_DEFAULT_SONNET_MODEL_NAME"], "glm-5.4");
        assert_eq!(
            claude.env["ANTHROPIC_DEFAULT_HAIKU_MODEL"],
            "glm-5.3-flash[1m]"
        );
        assert_eq!(claude.env["ANTHROPIC_API_KEY"], "");
        assert_eq!(claude.env["CLAUDE_CODE_USE_BEDROCK"], "");
        assert!(!claude.env.contains_key("ANTHROPIC_AUTH_TOKEN"));
        assert!(!claude.env.contains_key("ANTHROPIC_BASE_URL"));
    }

    #[test]
    fn a_bare_claude_model_runs_on_the_gateway_that_has_it_own_first_and_direct_without_a_hub_key()
    {
        let mut snap = claude_catalog();
        // The hub holds no key for the machine's own gateway: the machine
        // reaches it itself.
        snap.sources[0].sealed_key = None;
        snap.sources[0].source.has_key = false;
        let machine = snap.machine("mac");
        let plan = build_model_launch_plan(&snap, &input(machine, "claude", Some("glm-5.4[1M]")));
        assert_eq!(plan.source_id.as_deref(), Some("src_aaaaaaaa"));
        let claude = plan.launch.as_ref().unwrap().claude.as_ref().unwrap();
        assert!(claude.key_here);
        assert!(plan.relay_sources.is_empty());
        assert_eq!(plan.model.as_deref(), Some("glm-5.4[1m]"));

        // The same model is on the machine's own gateway: that one is chosen
        // even when the session last ran on the other one.
        let mut plan_input = input(machine, "claude", Some("glm-5.4"));
        plan_input.model_source_id = Some("src_bbbbbbbb");
        let plan = build_model_launch_plan(&snap, &plan_input);
        assert_eq!(plan.source_id.as_deref(), Some("src_aaaaaaaa"));
        // ...and the plan says the session was on a gateway out of reach.
        assert_eq!(
            plan.fallback,
            Some((
                "glm-5.4".to_string(),
                "glm-5.4[1m]".to_string(),
                Some("no-key")
            ))
        );
    }

    #[test]
    fn a_claude_pick_on_a_gateway_nobody_holds_a_key_for_is_refused_when_picked() {
        let snap = claude_catalog();
        let machine = snap.machine("mac");
        let mut picked = input(machine, "claude", Some("src_bbbbbbbb:glm-5.4"));
        picked.purpose = Purpose::Switch;
        let plan = build_model_launch_plan(&snap, &picked);
        assert_eq!(plan.unavailable, Some(("glm-5.4".to_string(), "no-key")));
        assert!(plan.launch.is_none());

        // An explicit pick names the gateway: a session that already has it
        // is not quietly moved to another one either.
        let spawned = build_model_launch_plan(
            &snap,
            &input(machine, "claude", Some("src_bbbbbbbb:glm-5.4")),
        );
        assert_eq!(spawned.unavailable, Some(("glm-5.4".to_string(), "no-key")));
        assert!(spawned.launch.is_none());

        // A bare model of a gateway out of reach, though, starts on the
        // machine's own gateway when that has it too — and the plan says so.
        let mut bare = input(machine, "claude", Some("glm-5.4"));
        bare.model_source_id = Some("src_bbbbbbbb");
        let plan = build_model_launch_plan(&snap, &bare);
        assert!(plan.unavailable.is_none());
        assert_eq!(plan.source_id.as_deref(), Some("src_aaaaaaaa"));
        assert_eq!(
            plan.fallback,
            Some((
                "glm-5.4".to_string(),
                "glm-5.4[1m]".to_string(),
                Some("no-key")
            ))
        );
    }

    #[test]
    fn a_claude_alias_the_catalog_does_not_know_is_handed_to_the_own_gateway_as_it_is() {
        let snap = claude_catalog();
        let machine = snap.machine("mac");
        let plan = build_model_launch_plan(&snap, &input(machine, "claude", Some("sonnet[1m]")));
        assert_eq!(plan.source_id.as_deref(), Some("src_aaaaaaaa"));
        let claude = plan.launch.as_ref().unwrap().claude.as_ref().unwrap();
        assert_eq!(claude.model, "sonnet[1m]");
        assert_eq!(claude.env["ANTHROPIC_MODEL"], "sonnet[1m]");
    }

    #[test]
    fn a_switched_off_or_empty_catalog_says_nothing() {
        let mut snap = claude_catalog();
        snap.disabled = true;
        let machine = snap.machine("mac");
        assert_eq!(
            build_model_launch_plan(&snap, &input(machine, "claude", Some("glm-5.4"))),
            CatalogPlan::default()
        );
        let empty = snapshot(vec![], vec![], vec![managed_machine()]);
        let machine = empty.machine("mac");
        assert_eq!(
            build_model_launch_plan(&empty, &input(machine, "claude", Some("glm-5.4"))),
            CatalogPlan::default()
        );
    }

    #[test]
    fn a_loopback_gateway_is_reached_by_its_own_machine_only() {
        let mut snap = claude_catalog();
        let local = SourceEntry {
            source: ModelCatalogSource {
                id: "src_dddddddd".into(),
                name: "kiro".into(),
                base_url: "http://127.0.0.1:18789".into(),
                machine_id: Some("other".into()),
                claude: Some(CatalogSourceClaude::default()),
                ..Default::default()
            },
            sealed_key: None,
            created_at: 0,
        };
        snap.sources.push(local.clone());
        snap.models.push(model(
            "src_dddddddd",
            "claude-sonnet-5.5",
            &["claude"],
            true,
        ));
        let machine = snap.machine("mac");
        let mut picked = input(machine, "claude", Some("src_dddddddd:claude-sonnet-5.5"));
        picked.purpose = Purpose::Switch;
        let plan = build_model_launch_plan(&snap, &picked);
        assert_eq!(
            plan.unavailable,
            Some(("claude-sonnet-5.5".to_string(), "machine-local"))
        );

        // On the machine it belongs to it is direct.
        let mut own = SourceEntry {
            source: ModelCatalogSource {
                machine_id: Some("mac".into()),
                ..local.source.clone()
            },
            sealed_key: None,
            created_at: 0,
        };
        own.source.machine_id = Some("mac".into());
        snap.sources[2] = own;
        let machine = snap.machine("mac");
        let mut picked = input(machine, "claude", Some("src_dddddddd:claude-sonnet-5.5"));
        picked.purpose = Purpose::Switch;
        let plan = build_model_launch_plan(&snap, &picked);
        assert!(plan.unavailable.is_none(), "{:?}", plan.unavailable);
        let claude = plan.launch.as_ref().unwrap().claude.as_ref().unwrap();
        assert!(claude.key_here);
        assert!(plan.relay_sources.is_empty());
    }

    #[test]
    fn a_dsh_pick_of_a_catalog_route_on_a_managed_machine_mounts_every_gateway_and_relays() {
        let snap = snapshot(
            vec![
                source(
                    "src_aaaaaaaa",
                    "https://home.example.com",
                    &["claude", "dsh"],
                    true,
                    true,
                ),
                source(
                    "src_dddddddd",
                    "https://gpt.example.com/v1",
                    &["dsh"],
                    false,
                    true,
                ),
            ],
            vec![
                model("src_aaaaaaaa", "glm-5.4", &["claude", "dsh"], true),
                model("src_dddddddd", "gpt-x", &["dsh"], true),
            ],
            vec![managed_machine()],
        );
        let machine = snap.machine("mac");
        let plan = build_model_launch_plan(
            &snap,
            &input(machine, "dsh", Some(r#"["berry-dddddddd","gpt-x"]"#)),
        );
        assert_eq!(plan.source_id.as_deref(), Some("src_dddddddd"));
        assert!(
            plan.model.is_none(),
            "the stored value is already dsh's own"
        );
        let dsh = plan.launch.as_ref().unwrap().dsh.as_ref().unwrap();
        assert!(
            dsh.own.is_some(),
            "the machine's own gateway stays on the fixed route"
        );
        assert_eq!(dsh.routes.len(), 1);
        let route = &dsh.routes[0];
        assert_eq!(route.route, "berry-dddddddd");
        assert_eq!(route.base_url, "https://gpt.example.com/v1");
        assert_eq!(route.api_key_env, "BERRY_DSH_KEY_dddddddd");
        assert!(!route.key_here);
        assert_eq!(route.models[0].id, "gpt-x");
        assert_eq!(
            route.raw_models.as_ref().unwrap()["gpt-x"]["name"],
            "gpt-x name"
        );
        assert_eq!(plan.relay_sources, vec!["dsh:src_dddddddd"]);
    }

    #[test]
    fn on_a_machine_with_its_own_dsh_routes_the_fixed_route_is_pointed_at_the_relay() {
        let mut snap = snapshot(
            vec![
                source(
                    "src_aaaaaaaa",
                    "https://home.example.com",
                    &["claude", "dsh"],
                    true,
                    true,
                ),
                source(
                    "src_cccccccc",
                    "https://super.example.com/v1",
                    &["dsh"],
                    false,
                    true,
                ),
                source(
                    "src_dddddddd",
                    "https://gpt.example.com/v1",
                    &["dsh"],
                    false,
                    true,
                ),
            ],
            vec![
                model("src_aaaaaaaa", "glm-5.4", &["claude", "dsh"], true),
                model("src_cccccccc", "glm-5.4", &["dsh"], true),
                model("src_dddddddd", "gpt-x", &["dsh"], true),
            ],
            vec![routes_machine()],
        );
        snap.sources[2].source.dsh.as_mut().unwrap().protocol = Some("openai-responses".into());
        let machine = snap.machine("mac");

        // The fixed route as the machine has it: the model is under the
        // pointed route, from the gateway behind it.
        let plan = build_model_launch_plan(
            &snap,
            &input(machine, "dsh", Some(r#"["deepseek-official","glm-5.4"]"#)),
        );
        assert_eq!(plan.source_id.as_deref(), Some("src_aaaaaaaa"));
        let dsh = plan.launch.as_ref().unwrap().dsh.as_ref().unwrap();
        assert!(
            dsh.fixed.is_none(),
            "the machine already holds the fixed gateway's key: no relay rewrite"
        );
        assert!(
            dsh.own.is_none(),
            "a `routes` machine's fixed route config is not rewritten whole"
        );
        assert_eq!(dsh.own_routes.len(), 1);
        assert_eq!(dsh.own_routes[0].route, "super");
        assert_eq!(
            dsh.own_routes[0].config["baseURL"], "https://super.example.com",
            "the `/v1` the Anthropic protocol strips"
        );
        assert_eq!(
            dsh.own_routes[0].models[0].raw.as_ref().unwrap()["maxTokens"],
            65536
        );
        // Every other gateway the machine reaches through the hub is a route
        // of the session too (the catalog's routes are mounted beside its own).
        assert_eq!(plan.relay_sources, vec!["dsh:src_dddddddd"]);
        assert!(
            dsh.routes
                .iter()
                .any(|route| route.route == "berry-dddddddd")
        );

        // A model of one of the machine's own routes: dsh runs it as it is.
        let plan = build_model_launch_plan(
            &snap,
            &input(machine, "dsh", Some(r#"["super","glm-5.4"]"#)),
        );
        assert_eq!(plan.source_id.as_deref(), Some("src_cccccccc"));
        assert!(
            !plan.relay_sources.contains(&"dsh:src_cccccccc".to_string()),
            "own routes are the machine's own"
        );

        // A catalog route is mounted beside the machine's own, under its own
        // name, and reached through the relay.
        let plan = build_model_launch_plan(
            &snap,
            &input(machine, "dsh", Some(r#"["berry-dddddddd","gpt-x"]"#)),
        );
        let dsh = plan.launch.as_ref().unwrap().dsh.as_ref().unwrap();
        let route = dsh
            .routes
            .iter()
            .find(|route| route.route == "berry-dddddddd")
            .expect("mounted");
        assert_eq!(route.api.as_deref(), Some("openai-responses"));
        assert!(plan.relay_sources.contains(&"dsh:src_dddddddd".to_string()));
    }

    #[test]
    fn a_session_naming_a_gateway_by_its_name_from_before_the_rename_opens_on_it() {
        let snap = snapshot(
            vec![
                source(
                    "src_aaaaaaaa",
                    "https://home.example.com",
                    &["claude", "dsh"],
                    true,
                    true,
                ),
                source(
                    "src_cccccccc",
                    "https://super.example.com/v1",
                    &["dsh"],
                    false,
                    true,
                ),
                source(
                    "src_dddddddd",
                    "https://gpt.example.com/v1",
                    &["dsh"],
                    false,
                    true,
                ),
            ],
            vec![
                model("src_aaaaaaaa", "glm-5.4", &["claude", "dsh"], true),
                model("src_cccccccc", "glm-5.4", &["dsh"], true),
                model("src_dddddddd", "gpt-x", &["dsh"], true),
            ],
            vec![routes_machine()],
        );
        let machine = snap.machine("mac");
        // The old hub mounted the catalog's routes as `hapi-<id>`; a session
        // started then still says so, and dsh opens it on that name or not at
        // all — so that is the name it is mounted under, with the model's
        // definition.
        let plan = build_model_launch_plan(
            &snap,
            &input(machine, "dsh", Some(r#"["hapi-dddddddd","gpt-x"]"#)),
        );
        assert_eq!(
            plan.source_id.as_deref(),
            Some("src_dddddddd"),
            "the gateway behind the former name"
        );
        let dsh = plan
            .launch
            .as_ref()
            .expect("a launch")
            .dsh
            .as_ref()
            .unwrap();
        let route = dsh
            .routes
            .iter()
            .find(|route| route.route == "hapi-dddddddd")
            .expect("mounted under the name the session gives it");
        assert_eq!(route.source_id, "src_dddddddd");
        assert_eq!(route.models[0].id, "gpt-x");
        assert_eq!(
            route.raw_models.as_ref().unwrap()["gpt-x"]["name"],
            "gpt-x name"
        );
        assert!(plan.relay_sources.contains(&"dsh:src_dddddddd".to_string()));
    }

    #[test]
    fn a_dsh_route_nobody_can_reach_is_refused_when_picked_and_kept_otherwise() {
        let mut snap = snapshot(
            vec![
                source(
                    "src_aaaaaaaa",
                    "https://home.example.com",
                    &["claude", "dsh"],
                    true,
                    true,
                ),
                source(
                    "src_dddddddd",
                    "https://gpt.example.com/v1",
                    &["dsh"],
                    false,
                    false,
                ),
            ],
            vec![
                model("src_aaaaaaaa", "glm-5.4", &["claude", "dsh"], true),
                model("src_dddddddd", "gpt-x", &["dsh"], true),
            ],
            vec![managed_machine()],
        );
        snap.sources[1].sealed_key = None;
        snap.sources[1].source.has_key = false;
        let machine = snap.machine("mac");
        let mut picked = input(machine, "dsh", Some(r#"["berry-dddddddd","gpt-x"]"#));
        picked.purpose = Purpose::Switch;
        let plan = build_model_launch_plan(&snap, &picked);
        assert_eq!(plan.unavailable, Some(("gpt-x".to_string(), "no-key")));
    }

    #[test]
    fn pickers_list_the_ticked_models_with_their_availability() {
        let mut snap = claude_catalog();
        snap.sources[1].sealed_key = None;
        snap.sources[1].source.has_key = false;
        let rows = claude_picker_rows(&snap, "mac", Some(("src_aaaaaaaa", "glm-5.4")));
        let glm: Vec<_> = rows
            .iter()
            .filter(|row| row.value.contains("glm-5.4"))
            .collect();
        assert_eq!(glm.len(), 2);
        let home = glm
            .iter()
            .find(|row| row.source_id.as_deref() == Some("src_aaaaaaaa"))
            .unwrap();
        assert!(home.available && home.is_current);
        assert_eq!(home.source_name.as_deref(), Some("gw src_aaaaaaaa"));
        let work = glm
            .iter()
            .find(|row| row.source_id.as_deref() == Some("src_bbbbbbbb"))
            .unwrap();
        assert!(!work.available);
        assert_eq!(work.unavailable_reason, Some("no-key"));

        let dsh_snap = snapshot(
            vec![source(
                "src_aaaaaaaa",
                "https://home.example.com",
                &["dsh"],
                false,
                true,
            )],
            vec![model("src_aaaaaaaa", "glm-5.4", &["dsh"], true)],
            vec![managed_machine()],
        );
        let rows = dsh_picker_rows(
            &dsh_snap,
            "mac",
            Some((r#"["deepseek-official","glm-5.4"]"#, None)),
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].value, r#"["deepseek-official","glm-5.4"]"#);
        assert_eq!(rows[0].name, "glm-5.4 name");
        assert!(rows[0].is_current);
    }

    #[test]
    fn a_model_definition_is_carried_as_far_as_its_bounds_allow() {
        let whole = plan_model_value(&serde_json::json!({
            "id": "glm-5.4", "name": " GLM 5.4 ", "description": "the model",
            "contextWindow": 200_000, "maxTokens": 8192,
            "imagePixelBudget": 1000, "imageMaxBytes": 3_000_000,
            "systemPromptUpdate": "append", "toolUpdate": "replace",
            "inputModalities": ["text", " image ", "", "pdf"]
        }))
        .unwrap();
        assert_eq!(
            whole,
            DshModelEntry {
                id: "glm-5.4".into(),
                name: Some("GLM 5.4".into()),
                context_window: Some(200_000),
                max_tokens: Some(8192),
                description: Some("the model".into()),
                image_pixel_budget: Some(1000),
                image_max_bytes: Some(3_000_000),
                system_prompt_update: Some("append".into()),
                tool_update: Some("replace".into()),
                input_modalities: Some(vec![
                    "text".to_string(),
                    "image".to_string(),
                    "pdf".to_string()
                ]),
            }
        );
        // Past a bound, or not of the kind: left out, the rest kept.
        let partial = plan_model_value(&serde_json::json!({
            "id": "glm-5.4", "description": "   ", "maxTokens": 0, "imagePixelBudget": -1,
            "toolUpdate": 64, "inputModalities": ["   ", ""]
        }))
        .unwrap();
        assert_eq!(partial.description, None);
        assert_eq!(partial.max_tokens, None);
        assert_eq!(partial.image_pixel_budget, None);
        assert_eq!(partial.tool_update, None);
        assert_eq!(partial.input_modalities, None);
        assert_eq!(partial.id, "glm-5.4");
    }
}
