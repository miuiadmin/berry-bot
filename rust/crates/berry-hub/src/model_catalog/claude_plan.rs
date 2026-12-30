//! Claude launch planning and target resolution extracted from
//! `model_catalog/plan.rs` (graduating `plan.rs` < 1,500 lines).

use std::collections::BTreeMap;

use berry_protocol::{
    CLAUDE_LAUNCH_BLANK_ENV_KEYS, ModelCatalogModel, ModelCatalogSource,
    normalize_claude_1m_suffix, parse_claude_catalog_value, strip_claude_1m_suffix,
};

use super::plan::{
    ALIAS_SEAT_KEYS, CLAUDE_ALIASES, PlanInput, Purpose, ReasonCode, models_of, non_blank,
    own_source_id, reach,
};
use super::{Snapshot, SourceEntry};

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

pub(super) struct ClaudeTarget<'a> {
    pub(super) source: &'a SourceEntry,
    pub(super) claude_model: String,
}

impl ClaudeTarget<'_> {
    pub(super) fn source_id(&self) -> &str {
        &self.source.source.id
    }
}

pub(super) fn row_for_claude_model<'a>(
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
pub(super) fn default_row<'a>(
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

pub(super) struct ResolvedClaude<'a> {
    pub(super) target: Option<ClaudeTarget<'a>>,
    pub(super) unavailable: Option<(String, ReasonCode)>,
    pub(super) fallback: Option<String>,
    pub(super) fallback_reason: Option<ReasonCode>,
}

pub(super) fn resolve_claude_target<'a>(
    snap: &'a Snapshot,
    input: &PlanInput,
) -> ResolvedClaude<'a> {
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
