//! Gateway probing, session launch planning, relay token issuance, and
//! catalog helpers extracted from `model_catalog.rs` (graduating `model_catalog.rs` < 1,500 lines).

use std::collections::BTreeMap;
use std::sync::Arc;

use base64::Engine as _;
use berry_protocol::{
    CLAUDE_LAUNCH_ENV_KEYS, CODEX_DEFAULT_PROTOCOL, CatalogSourceClaude, CatalogSourceCodex,
    CatalogSourceDsh, CollectedClaudeSetup, CollectedGateway, DSH_DEFAULT_PROTOCOL, MachineClaude,
    ModelCatalogMachine, ModelCatalogModel, ModelCatalogSource, ModelLaunchPlan,
    ProbeModelSourcesRequest, ProbeModelSourcesResponse, ProbeResult, ProbeSource, RELAY_AGENTS,
    ReachabilityView, RelayGrant, is_loopback_gateway, normalize_gateway_url,
    strip_claude_1m_suffix,
};
use berry_store::{NewRelayToken, RelayTokenRow};
use futures_util::StreamExt;
use rand::RngCore;

use super::plan::{self, CatalogPlan, PlanInput, Purpose};
use super::{
    CatalogError, MintedToken, ModelCatalog, PROBE_CONCURRENCY, PROBE_EVERY_MS, Snapshot,
    SourceEntry, TOKENS_PER_SESSION, TOUCH_EVERY_MS, now_ms, random_id, sha256_hex,
};
use crate::model_keys::KeyCipher;

impl ModelCatalog {
    /// Whether this machine's probes are due: it has none, or they are older
    /// than [`PROBE_EVERY_MS`], or a gateway lies within its reach that it has
    /// not been asked about yet (one added since it was last probed, one
    /// another machine's read gained the hub a key for, or all of them after
    /// it was away).
    pub async fn probe_is_due(&self, machine_id: &str) -> bool {
        let snap = self.snapshot().await;
        let reachability = self.reachability.lock().await;
        let Some(probes) = reachability.by_machine.get(machine_id) else {
            return true;
        };
        let last = probes.values().filter_map(|probe| probe.checked_at).max();
        if last.is_none_or(|last| now_ms() - last >= PROBE_EVERY_MS) {
            return true;
        }
        snap.sources.iter().any(|entry| {
            RELAY_AGENTS.iter().any(|agent| {
                entry.source.serves(agent)
                    && snap.reach_to(machine_id, &entry.source.id, agent).is_ok()
            }) && !probes.contains_key(&entry.source.id)
        })
    }

    /// Probe a machine: every gateway of the catalog, with the key that
    /// reaches it — the hub's own where it holds one, the machine's own
    /// elsewhere, which `ask_runner` gets from the machine (`capable` says it
    /// can be asked; otherwise those are `skipped`). What came of it is kept
    /// for the settings page — connectivity only, never a model listing
    /// (`2.2-W1-08` / P10). Whether the probes are due is the caller's to say
    /// ([`Self::probe_is_due`]); one machine is probed once at a time, and an
    /// ask that comes meanwhile counts as answered by the one under way.
    pub async fn probe_machine<F, Fut>(
        &self,
        machine_id: &str,
        capable: bool,
        ask_runner: F,
    ) -> Result<(usize, usize), CatalogError>
    where
        F: FnOnce(ProbeModelSourcesRequest) -> Fut,
        Fut: std::future::Future<Output = Result<ProbeModelSourcesResponse, String>>,
    {
        if !self
            .reachability
            .lock()
            .await
            .probing
            .insert(machine_id.to_string())
        {
            return Ok((0, 0));
        }
        let result = self
            .probe_machine_inner(machine_id, capable, ask_runner)
            .await;
        self.reachability.lock().await.probing.remove(machine_id);
        result
    }

    async fn probe_machine_inner<F, Fut>(
        &self,
        machine_id: &str,
        capable: bool,
        ask_runner: F,
    ) -> Result<(usize, usize), CatalogError>
    where
        F: FnOnce(ProbeModelSourcesRequest) -> Fut,
        Fut: std::future::Future<Output = Result<ProbeModelSourcesResponse, String>>,
    {
        let snap = self.snapshot().await;
        let checked_at = now_ms();
        let mut views: BTreeMap<String, ReachabilityView> = snap
            .sources
            .iter()
            .map(|entry| {
                let mut view = ReachabilityView {
                    claude: berry_probe::skipped("no-key"),
                    dsh: berry_probe::skipped("no-key"),
                    codex: entry
                        .source
                        .codex
                        .as_ref()
                        .map(|_| berry_probe::skipped("no-key")),
                    checked_at: Some(checked_at),
                };
                if entry.source.disabled {
                    view.claude = berry_probe::skipped("gateway-disabled");
                    view.dsh = berry_probe::skipped("gateway-disabled");
                    if let Some(codex) = view.codex.as_mut() {
                        *codex = berry_probe::skipped("gateway-disabled");
                    }
                }
                (entry.source.id.clone(), view)
            })
            .collect();
        // What the hub asks itself, and what the machine is asked.
        let mut hub_side: Vec<(usize, ProbeAgent)> = Vec::new();
        let mut own_side: Vec<(usize, ProbeAgent)> = Vec::new();
        for (index, entry) in snap.sources.iter().enumerate() {
            if entry.source.disabled {
                continue;
            }
            for agent_name in RELAY_AGENTS {
                if !entry.source.serves(agent_name) {
                    continue;
                }
                let Some(agent) = ProbeAgent::from_name(agent_name) else {
                    continue;
                };
                let view = views
                    .get_mut(&entry.source.id)
                    .expect("every source has a view");
                let slot = agent.slot_mut(view);
                if entry
                    .source
                    .relay_machine_id
                    .as_deref()
                    .is_some_and(|machine| !machine.trim().is_empty())
                {
                    // Pinned sources live behind the pinned machine's runner:
                    // the hub must not dial their loopback address itself.
                    *slot = berry_probe::skipped("pinned-machine");
                    continue;
                }
                match snap.reach_to(machine_id, &entry.source.id, agent_name) {
                    Ok(plan::Reach::Relay) => hub_side.push((index, agent)),
                    Ok(plan::Reach::Direct) => {
                        if agent == ProbeAgent::Codex {
                            // Codex has no runner-side probe (no local codex
                            // collection yet); only hub-held keys can be probed.
                            *slot = berry_probe::skipped("machine-local");
                        } else {
                            own_side.push((index, agent));
                            *slot = berry_probe::skipped("machine-offline");
                        }
                    }
                    Err(reason) => *slot = berry_probe::skipped(reason),
                }
            }
        }

        // The hub's own probes.
        let targets: Vec<(usize, ProbeAgent, ProbeSource, Vec<u8>)> = hub_side
            .iter()
            .filter_map(|(index, agent)| {
                let entry = &snap.sources[*index];
                Some((
                    *index,
                    *agent,
                    probe_of(&snap, entry, agent.name(), None),
                    self.open_key(&snap, &entry.source.id)?,
                ))
            })
            .collect();
        let results: Vec<(usize, ProbeAgent, ProbeResult)> = futures_util::stream::iter(targets)
            .map(|(index, agent, probe, key)| async move {
                let default_protocol = if agent == ProbeAgent::Codex {
                    CODEX_DEFAULT_PROTOCOL
                } else {
                    DSH_DEFAULT_PROTOCOL
                };
                let result = self
                    .prober
                    .probe(
                        &probe.base_url,
                        Some(&String::from_utf8_lossy(&key)),
                        probe.probe_model.as_deref(),
                        probe.protocol.as_deref().unwrap_or(default_protocol),
                    )
                    .await;
                (index, agent, result)
            })
            .buffer_unordered(PROBE_CONCURRENCY)
            .collect()
            .await;
        for (index, agent, result) in results {
            let entry = &snap.sources[index];
            let view = views
                .get_mut(&entry.source.id)
                .expect("every source has a view");
            *agent.slot_mut(view) = result;
        }

        // The machine's own probes, for the gateways only it holds a key for.
        if capable && !own_side.is_empty() {
            let record = snap.machine(machine_id);
            let sources: Vec<ProbeSource> = own_side
                .iter()
                .map(|(index, agent)| probe_of(&snap, &snap.sources[*index], agent.name(), record))
                .collect();
            match ask_runner(ProbeModelSourcesRequest { sources }).await {
                Ok(response) => {
                    for result in response.results {
                        for (index, agent) in &own_side {
                            let entry = &snap.sources[*index];
                            if entry.source.id != result.id {
                                continue;
                            }
                            let view = views
                                .get_mut(&entry.source.id)
                                .expect("every source has a view");
                            let probe = match agent {
                                ProbeAgent::Claude => result.claude.clone(),
                                ProbeAgent::Dsh => result.dsh.clone(),
                                ProbeAgent::Codex => continue,
                            };
                            *agent.slot_mut(view) = probe;
                        }
                    }
                }
                Err(err) => tracing::warn!(
                    machine_id,
                    error = %err,
                    "the machine could not probe its own gateways"
                ),
            }
        }

        let mut reachability = self.reachability.lock().await;
        reachability
            .by_machine
            .insert(machine_id.to_string(), views);
        reachability.offline_since.remove(machine_id);
        Ok((0, 0))
    }

    /// Called now and then with the machines that are away: one away for ten
    /// minutes has its probes forgotten (they would be stale when it is
    /// back). One that is back stops counting.
    pub async fn note_away(&self, away: &[String], now: i64) {
        let mut reachability = self.reachability.lock().await;
        reachability
            .offline_since
            .retain(|machine_id, _| away.contains(machine_id));
        for machine_id in away {
            let since = *reachability
                .offline_since
                .entry(machine_id.clone())
                .or_insert(now);
            if now - since >= PROBE_EVERY_MS {
                reachability.by_machine.remove(machine_id);
                reachability.offline_since.remove(machine_id);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Sessions
    // -----------------------------------------------------------------------

    /// The plan for a session, for a pick (`Switch`) or a start (`Spawn`).
    pub async fn plan_for(
        &self,
        session: &berry_store::SessionRow,
        purpose: Purpose,
        model: Option<&str>,
        was_model: Option<&str>,
    ) -> (Arc<Snapshot>, CatalogPlan) {
        let snap = self.snapshot().await;
        let Some(agent) = session
            .agent
            .as_deref()
            .map(str::trim)
            .filter(|a| !a.is_empty())
        else {
            return (snap, CatalogPlan::default());
        };
        let Some(machine_id) = session
            .machine_id
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
        else {
            return (snap, CatalogPlan::default());
        };
        let model_source_id = session
            .metadata
            .as_ref()
            .and_then(|metadata| metadata.get("modelSourceId"))
            .and_then(serde_json::Value::as_str);
        let plan = plan::build_model_launch_plan(
            &snap,
            &PlanInput {
                machine_id,
                machine: snap.machine(machine_id),
                agent,
                model: model.or(session.model.as_deref()),
                model_source_id,
                purpose,
                was_model,
            },
        );
        (snap, plan)
    }

    /// What a prompt states about how the session reaches its model: the
    /// launch plan, and the session's relay grant for the gateways the plan
    /// reaches through the hub. `None` when the catalog says nothing for the
    /// session (it runs on what the machine has).
    pub async fn session_launch(
        &self,
        session: &berry_store::SessionRow,
        command_id: Option<&str>,
    ) -> Result<Option<(ModelLaunchPlan, Option<RelayGrant>)>, CatalogError> {
        let Some(agent) = session.agent.as_deref() else {
            return Ok(None);
        };
        if !RELAY_AGENTS.contains(&agent) {
            return Ok(None);
        }
        let (snap, plan) = self.plan_for(session, Purpose::Spawn, None, None).await;
        let Some(mut launch) = plan.launch else {
            return Ok(None);
        };
        let relay = if plan.relay_sources.is_empty() {
            None
        } else {
            let grant = self
                .token_for(
                    &session.id,
                    session.machine_id.as_deref().unwrap_or_default(),
                    &session.namespace,
                    &plan.relay_sources,
                    command_id,
                )
                .await?;
            if let Some(fixed) = launch.dsh.as_mut().and_then(|dsh| dsh.fixed.as_mut()) {
                fixed.base_url = berry_protocol::LOCAL_MODEL_GATEWAY_URL.to_string();
            }
            Some(grant)
        };
        let _ = snap;
        Ok(Some((launch, relay)))
    }

    /// The session's token for `gateways` (`claude:src_…`): the one it has
    /// while that covers them, else a new one (the old ones stay good until
    /// the session ends).
    pub async fn token_for(
        &self,
        session_id: &str,
        machine_id: &str,
        namespace: &str,
        gateways: &[String],
        command_id: Option<&str>,
    ) -> Result<RelayGrant, CatalogError> {
        let url_base = self.relay_url_base().ok_or_else(|| {
            CatalogError::Unavailable(
                "the hub has no public URL (BERRY_PUBLIC_URL) to relay model calls through".into(),
            )
        })?;
        let mut wanted: Vec<String> = Vec::new();
        for gateway in gateways {
            if !wanted.iter().any(|known| known == gateway) {
                wanted.push(gateway.clone());
            }
        }
        let now = now_ms();
        let mut minted = self.minted.lock().await;
        if let Some(current) = minted.get(session_id)
            && current.machine_id == machine_id
            && wanted
                .iter()
                .all(|gateway| current.gateways.iter().any(|known| known == gateway))
        {
            return Ok(RelayGrant {
                url_base,
                token: current.token.clone(),
                sources: current.gateways.clone(),
                expires_at: now + self.token_idle_ms,
            });
        }
        let mut bytes = [0u8; 24];
        rand::rngs::OsRng.fill_bytes(&mut bytes);
        let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes);
        let hash = sha256_hex(token.as_bytes());
        self.store
            .insert_relay_token(&NewRelayToken {
                token_hash: hash.clone(),
                session_id: session_id.to_string(),
                machine_id: machine_id.to_string(),
                namespace: namespace.to_string(),
                gateways: wanted.clone(),
                command_id: command_id.map(str::to_string),
                issued_at: now,
            })
            .await?;
        minted.insert(
            session_id.to_string(),
            MintedToken {
                token: token.clone(),
                gateways: wanted.clone(),
                machine_id: machine_id.to_string(),
                namespace: namespace.to_string(),
            },
        );
        drop(minted);
        // Beyond what a session keeps, the least recently used tokens go.
        let tokens = self.store.relay_tokens_for_session(session_id).await?;
        let live: Vec<&RelayTokenRow> = tokens
            .iter()
            .filter(|token| token.revoked_at.is_none())
            .collect();
        if live.len() > TOKENS_PER_SESSION {
            let mut victims: Vec<&RelayTokenRow> = live
                .iter()
                .copied()
                .filter(|token| token.issued_at < now || token.last_used_at < now)
                .collect();
            victims.sort_by_key(|token| (token.last_used_at, token.issued_at));
            for victim in victims.iter().take(live.len() - TOKENS_PER_SESSION) {
                let _ = self.store.revoke_relay_token(&victim.token_hash, now).await;
            }
        }
        Ok(RelayGrant {
            url_base,
            token,
            sources: wanted,
            expires_at: now + self.token_idle_ms,
        })
    }

    /// Resolve a relay token: the session it belongs to and what it may
    /// reach, or `None` when it is unknown, revoked or idle-expired.
    pub async fn relay_token(&self, token: &str) -> Option<RelayTokenRow> {
        let hash = sha256_hex(token.trim().as_bytes());
        let row = self.store.relay_token_by_hash(&hash).await.ok()??;
        let now = now_ms();
        if row.revoked_at.is_some() || now - row.last_used_at > self.token_idle_ms {
            return None;
        }
        if now - row.last_used_at > TOUCH_EVERY_MS {
            let _ = self.store.touch_relay_token(&row.token_hash, now).await;
        }
        Some(row)
    }

    /// Withdraw every relay token of a namespace (`logout-all`): the stored
    /// hashes and the in-memory plaintext cache alike.
    pub async fn revoke_namespace(&self, namespace: &str) -> u64 {
        self.minted
            .lock()
            .await
            .retain(|_, minted| minted.namespace != namespace);
        match self
            .store
            .revoke_relay_tokens_for_namespace(namespace, now_ms())
            .await
        {
            Ok(count) => count,
            Err(err) => {
                tracing::warn!(error = %err, namespace, "failed to revoke relay tokens");
                0
            }
        }
    }

    /// Withdraw a session's tokens (it ended, was archived or deleted).
    pub async fn revoke_session(&self, session_id: &str) {
        self.minted.lock().await.remove(session_id);
        if let Err(err) = self
            .store
            .revoke_relay_tokens_for_session(session_id, now_ms())
            .await
        {
            tracing::warn!(error = %err, session_id, "failed to revoke relay tokens");
        }
    }
}

/// The machines whose records say they hold a key for a gateway, for either
/// agent, in the order of the records.
pub(super) fn machines_holding(snap: &Snapshot, source_id: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for machine in &snap.machines {
        let holds = machine
            .record
            .held_here("claude")
            .contains(&source_id.to_string())
            || machine
                .record
                .held_here("dsh")
                .contains(&source_id.to_string());
        if holds && !out.contains(&machine.record.name) {
            out.push(machine.record.name.clone());
        }
    }
    out
}

/// The models a machine's Claude Code seats name.
pub(super) fn claude_models_in_use(seats: &BTreeMap<String, String>) -> Vec<String> {
    CLAUDE_LAUNCH_ENV_KEYS
        .iter()
        .filter_map(|key| seats.get(*key))
        .map(|value| strip_claude_1m_suffix(value).to_string())
        .collect()
}

/// The machines that still use a model, as their records say.
pub(super) fn machines_using_model(snap: &Snapshot, row: &ModelCatalogModel) -> Vec<String> {
    let id = strip_claude_1m_suffix(&row.model);
    snap.machines
        .iter()
        .filter(|machine| {
            let claude = row.agents.iter().any(|a| a == "claude")
                && machine.record.claude.as_ref().is_some_and(|claude| {
                    claude.own_source_id.as_deref() == Some(row.source_id.as_str())
                        && claude_models_in_use(&claude.seats)
                            .iter()
                            .any(|model| model == id)
                });
            let dsh = row.agents.iter().any(|a| a == "dsh")
                && machine.record.dsh.as_ref().is_some_and(|dsh| {
                    (dsh.own_source_id.as_deref() == Some(row.source_id.as_str())
                        && (dsh.own_models.iter().any(|entry| {
                            entry.get("id").and_then(serde_json::Value::as_str)
                                == Some(row.model.as_str())
                        }) || dsh.default_model_id.as_deref() == Some(row.model.as_str())))
                        || dsh.own_routes.iter().any(|route| {
                            route.source_id.as_deref() == Some(row.source_id.as_str())
                                && route.models.iter().any(|entry| entry.id == row.model)
                        })
                });
            claude || dsh
        })
        .map(|machine| machine.machine_id.clone())
        .collect()
}

/// The runner can have its setup read: it advertises `modelSetup`.
pub fn runner_reads_its_setup(capabilities: Option<&serde_json::Value>) -> bool {
    capabilities
        .and_then(|caps| caps.get("modelSetup"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

pub(super) fn fresh_id(prefix: &str, taken: impl Fn(&str) -> bool) -> String {
    loop {
        let id = random_id(prefix);
        if !taken(&id) {
            return id;
        }
    }
}

/// Seal and store a key on a gateway, unless it is empty. `true` when the
/// gateway gained a key (had none before).
pub(super) fn set_key(
    snap: &mut Snapshot,
    source_id: &str,
    value: &str,
    cipher: &KeyCipher,
) -> bool {
    let value = value.trim();
    if value.is_empty() || value.chars().count() > 4096 {
        return false;
    }
    let Some(entry) = snap
        .sources
        .iter_mut()
        .find(|entry| entry.source.id == source_id)
    else {
        return false;
    };
    if entry.holds_key() {
        return false;
    }
    let Ok(sealed) = cipher.seal(value.as_bytes()) else {
        return false;
    };
    entry.sealed_key = Some(Arc::new(sealed));
    entry.source.has_key = true;
    true
}

/// File Claude Code's setup as read on a machine.
pub(super) fn merge_claude(
    snap: &mut Snapshot,
    record: &mut ModelCatalogMachine,
    machine_id: &str,
    setup: &CollectedClaudeSetup,
    cipher: &KeyCipher,
    gained: &mut Vec<String>,
) {
    let seats: BTreeMap<String, String> = setup
        .seats
        .iter()
        .filter(|(key, _)| CLAUDE_LAUNCH_ENV_KEYS.contains(&key.as_str()))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    let managed = setup.status == "managed"
        && setup
            .base_url
            .as_deref()
            .is_some_and(|url| !url.trim().is_empty());
    if !managed {
        record.claude = Some(MachineClaude {
            status: if setup.status.is_empty() {
                "unconfigured".to_string()
            } else {
                setup.status.clone()
            },
            note: setup.note.clone(),
            own_source_id: None,
            seats,
            extra: BTreeMap::new(),
        });
        return;
    }
    let base_url = setup.base_url.clone().unwrap_or_default();
    let normalized = normalize_gateway_url(&base_url);
    let own_id = record
        .claude
        .as_ref()
        .and_then(|claude| claude.own_source_id.clone());
    // The gateway the machine points at: its own as the catalog knows it
    // (while the address is the same), else one at that address, else a new
    // one — the old one's Claude Code side filed under it when nobody else
    // holds it.
    let mut entry_index = own_id
        .as_deref()
        .and_then(|id| snap.sources.iter().position(|entry| entry.source.id == id))
        .filter(|index| normalize_gateway_url(&snap.sources[*index].source.base_url) == normalized)
        .or_else(|| {
            snap.sources.iter().position(|entry| {
                entry.source.claude.is_some()
                    && entry.source.machine_id.is_none()
                    && normalize_gateway_url(&entry.source.base_url) == normalized
                    && !is_loopback_gateway(&entry.source.base_url)
            })
        });
    if entry_index.is_none() {
        let id = fresh_id("src_", |candidate| {
            snap.sources
                .iter()
                .any(|entry| entry.source.id == candidate)
        });
        let loopback = is_loopback_gateway(&base_url);
        let former: Vec<String> = own_id
            .iter()
            .filter(|old| {
                !snap.machines.iter().any(|other| {
                    other.machine_id != machine_id && other.record.held_here("claude").contains(old)
                })
            })
            .cloned()
            .collect();
        snap.sources.push(SourceEntry {
            source: ModelCatalogSource {
                id: id.clone(),
                name: host_name_of(&base_url),
                base_url: base_url.clone(),
                machine_id: loopback.then(|| machine_id.to_string()),
                relay_machine_id: None,
                serving_runtime_id: Some(machine_id.to_string()),
                former_ids: Vec::new(),
                claude_former_ids: former,
                dsh_former_ids: Vec::new(),
                dsh_route: None,
                claude: Some(CatalogSourceClaude {
                    auth_env_name: setup
                        .auth_env_name
                        .clone()
                        .filter(|name| {
                            name == "ANTHROPIC_AUTH_TOKEN" || name == "ANTHROPIC_API_KEY"
                        })
                        .unwrap_or_else(|| "ANTHROPIC_AUTH_TOKEN".to_string()),
                    fast_model: seats
                        .get("ANTHROPIC_DEFAULT_HAIKU_MODEL")
                        .cloned()
                        .filter(|fast| !fast.trim().is_empty()),
                    context_1m: false,
                    extra: BTreeMap::new(),
                }),
                dsh: None,
                codex: None,
                disabled: false,
                discovered_at: Some(now_ms()),
                has_key: false,
                backup_source_id: None,
                extra: BTreeMap::new(),
            },
            sealed_key: None,
            created_at: now_ms(),
        });
        entry_index = Some(snap.sources.len() - 1);
    }
    let index = entry_index.unwrap_or_default();
    if snap.sources[index].source.serving_runtime_id.is_none() {
        snap.sources[index].source.serving_runtime_id = Some(machine_id.to_string());
    }
    let source_id = snap.sources[index].source.id.clone();
    if let Some(key) = setup.key.as_deref().filter(|key| !key.trim().is_empty())
        && !snap.sources[index].holds_key()
        && let Ok(sealed) = cipher.seal(key.trim().as_bytes())
    {
        snap.sources[index].sealed_key = Some(Arc::new(sealed));
        snap.sources[index].source.has_key = true;
        gained.push(source_id.clone());
    }
    record.claude = Some(MachineClaude {
        status: "managed".to_string(),
        note: None,
        own_source_id: Some(source_id.clone()),
        seats,
        extra: BTreeMap::new(),
    });
    // The models the machine's seats name are models of its gateway.
    for model in setup
        .seats
        .values()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty() && !CLAUDE_ALIASES.contains(value))
    {
        let bare = berry_protocol::strip_claude_1m_suffix(model);
        if snap.models.iter().any(|row| {
            row.source_id == source_id
                && (row.model == bare || row.claude_model.as_deref() == Some(bare))
        }) {
            continue;
        }
        let id = fresh_id("m_", |candidate| snap.model(candidate).is_some());
        snap.models.push(ModelCatalogModel {
            id,
            source_id: source_id.clone(),
            model: bare.to_string(),
            agents: vec!["claude".into()],
            shown_in_picker: true,
            origin: Some("machine".into()),
            ..Default::default()
        });
    }
}

/// File one gateway a machine's agent platform (Codex / dsh / Claude Code)
/// is configured with (2.2-W1-08 / P10).
///
/// The gateway is filed under a source matching the same address and the
/// same platform facet (so two dsh routes on one gateway stay two channels);
/// the first machine to report a source becomes its serving runtime. The key
/// reported with it is sealed into the hub (all keys are kept centrally) and
/// replaces the stored one when it differs. The models are exactly the ones
/// the platform config declares; new rows start shown (`shown_in_picker =
/// true`) while an owner's explicit tick survives re-collection.
pub(super) fn merge_collected_gateway(
    snap: &mut Snapshot,
    machine_id: &str,
    gateway: &CollectedGateway,
    cipher: &KeyCipher,
    gained: &mut Vec<String>,
) {
    let platform = gateway.platform.trim();
    // ACP-family platforms (Pi, OpenCode, Cursor, Copilot, Agy) speak one of
    // the four protocols; they file under the generic gateway facet and keep
    // their platform name for the settings view (`2.2-W1-08` / P10).
    let facet_platform = match platform {
        "claude" => "claude",
        "codex" => "codex",
        "dsh" => "dsh",
        "pi" | "cursor" | "opencode" | "copilot" | "agy" => "dsh",
        _ => return,
    };
    let Some(base_url) = gateway
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
    else {
        return;
    };
    let normalized = normalize_gateway_url(base_url);
    let channel = gateway.channel.trim();
    let matches_existing = |entry: &SourceEntry| {
        normalize_gateway_url(&entry.source.base_url) == normalized
            && match facet_platform {
                "claude" => entry.source.claude.is_some(),
                "codex" => entry.source.codex.is_some(),
                "dsh" => entry.source.dsh.as_ref().is_some_and(|dsh| {
                    let route_name = dsh.route_name.as_deref().map(str::trim).unwrap_or("");
                    let dsh_route = entry
                        .source
                        .dsh_route
                        .as_deref()
                        .map(str::trim)
                        .unwrap_or("");
                    // `dsh_route` is the machine's own route id (the value
                    // `hub.collect` reports as the channel); `route_name` is
                    // the display name older reads stored. Both name the same
                    // channel.
                    !channel.is_empty() && (route_name == channel || dsh_route == channel)
                }),
                _ => false,
            }
    };
    // Prefer the earliest source when a catalog already holds duplicates:
    // sessions, relay tokens and machine groups point at the older id.
    let index = snap
        .sources
        .iter()
        .enumerate()
        .filter(|(_, entry)| matches_existing(entry))
        .map(|(index, _)| index)
        .min_by_key(|index| snap.sources[*index].created_at)
        .unwrap_or_else(|| {
            let id = fresh_id("src_", |candidate| {
                snap.sources
                    .iter()
                    .any(|entry| entry.source.id == candidate)
            });
            let name = gateway
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(str::to_string)
                .or_else(|| (!channel.is_empty()).then(|| channel.to_string()))
                .unwrap_or_else(|| host_name_of(base_url));
            let loopback = is_loopback_gateway(base_url);
            snap.sources.push(SourceEntry {
                source: ModelCatalogSource {
                    id: id.clone(),
                    name,
                    base_url: base_url.to_string(),
                    machine_id: loopback.then(|| machine_id.to_string()),
                    relay_machine_id: None,
                    serving_runtime_id: Some(machine_id.to_string()),
                    former_ids: Vec::new(),
                    claude_former_ids: Vec::new(),
                    dsh_former_ids: Vec::new(),
                    dsh_route: (facet_platform == "dsh" && !channel.is_empty())
                        .then(|| channel.to_string()),
                    claude: None,
                    dsh: None,
                    codex: None,
                    disabled: false,
                    discovered_at: Some(now_ms()),
                    has_key: false,
                    backup_source_id: None,
                    extra: BTreeMap::new(),
                },
                sealed_key: None,
                created_at: now_ms(),
            });
            snap.sources.len() - 1
        });
    if snap.sources[index].source.serving_runtime_id.is_none() {
        snap.sources[index].source.serving_runtime_id = Some(machine_id.to_string());
    }
    if facet_platform != platform || platform != "dsh" {
        snap.sources[index]
            .source
            .extra
            .entry("collectedPlatform".to_string())
            .or_insert_with(|| serde_json::Value::String(platform.to_string()));
    }
    match facet_platform {
        "codex" => {
            let entry = snap.sources[index]
                .source
                .codex
                .get_or_insert_with(CatalogSourceCodex::default);
            if entry.protocol.is_none() {
                entry.protocol = gateway
                    .protocol
                    .clone()
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty())
                    .or_else(|| Some(CODEX_DEFAULT_PROTOCOL.to_string()));
            }
        }
        "dsh" => {
            let entry = snap.sources[index]
                .source
                .dsh
                .get_or_insert_with(CatalogSourceDsh::default);
            if entry.route_name.is_none() && !channel.is_empty() {
                entry.route_name = Some(channel.to_string());
            }
            if entry.protocol.is_none() {
                entry.protocol = gateway
                    .protocol
                    .clone()
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty());
            }
        }
        "claude" => {
            snap.sources[index]
                .source
                .claude
                .get_or_insert_with(|| CatalogSourceClaude {
                    auth_env_name: gateway
                        .api_key_env
                        .clone()
                        .filter(|name| {
                            name == "ANTHROPIC_AUTH_TOKEN" || name == "ANTHROPIC_API_KEY"
                        })
                        .unwrap_or_else(|| "ANTHROPIC_AUTH_TOKEN".to_string()),
                    fast_model: None,
                    context_1m: false,
                    extra: BTreeMap::new(),
                });
        }
        _ => {}
    }
    if let Some(key) = gateway
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty())
        && let Ok(sealed) = cipher.seal(key.as_bytes())
    {
        snap.sources[index].sealed_key = Some(Arc::new(sealed));
        snap.sources[index].source.has_key = true;
        gained.push(snap.sources[index].source.id.clone());
    }
    if facet_platform == "dsh"
        && snap.sources[index].source.dsh_route.is_none()
        && !channel.is_empty()
    {
        snap.sources[index].source.dsh_route = Some(channel.to_string());
    }
    let source_id = snap.sources[index].source.id.clone();
    // A catalog written by an earlier read may hold two sources for the same
    // dsh channel (the platform channel and its own old route entry): fold
    // the duplicates into the earliest one and keep their ids as former ids
    // so sessions and tokens that name them still resolve.
    if facet_platform == "dsh" {
        let target_id_for_dedupe = snap.sources[index].source.id.clone();
        let target_url = normalize_gateway_url(&snap.sources[index].source.base_url);
        let target_protocol = snap.sources[index].source.dsh_protocol().to_string();
        let target_name = snap.sources[index].source.name.clone();
        let target_dsh_route = snap.sources[index].source.dsh_route.clone();
        let target_route_name = snap.sources[index]
            .source
            .dsh
            .as_ref()
            .and_then(|dsh| dsh.route_name.clone());
        let same_nonempty = |a: Option<&str>, b: Option<&str>| {
            let norm = |value: Option<&str>| {
                value
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string)
            };
            let a = norm(a);
            let b = norm(b);
            a.is_some() && a == b
        };
        let mut duplicates: Vec<usize> = snap
            .sources
            .iter()
            .enumerate()
            .filter(|(other_index, entry)| {
                *other_index != index
                    && entry.source.id != target_id_for_dedupe
                    && entry.source.dsh.is_some()
                    && normalize_gateway_url(&entry.source.base_url) == target_url
                    && entry.source.dsh_protocol() == target_protocol
                    && (entry.source.name == target_name
                        || same_nonempty(
                            entry.source.dsh_route.as_deref(),
                            target_dsh_route.as_deref(),
                        )
                        || same_nonempty(
                            entry
                                .source
                                .dsh
                                .as_ref()
                                .and_then(|dsh| dsh.route_name.as_deref()),
                            target_route_name.as_deref(),
                        ))
            })
            .map(|(other_index, _)| other_index)
            .collect();
        duplicates.sort_unstable();
        for duplicate_index in duplicates.into_iter().rev() {
            let other = snap.sources.remove(duplicate_index);
            let other_id = other.source.id.clone();
            let Some(target_index) = snap
                .sources
                .iter()
                .position(|entry| entry.source.id == target_id_for_dedupe)
            else {
                break;
            };
            {
                let target = &mut snap.sources[target_index];
                for former in std::iter::once(&other.source.id)
                    .chain(other.source.former_ids.iter())
                    .chain(other.source.dsh_former_ids.iter())
                {
                    if former != &target.source.id && !target.source.dsh_former_ids.contains(former)
                    {
                        target.source.dsh_former_ids.push(former.clone());
                    }
                }
                if target.sealed_key.is_none() && other.sealed_key.is_some() {
                    target.sealed_key = other.sealed_key.clone();
                    target.source.has_key = true;
                }
                if target.source.serving_runtime_id.is_none() {
                    target.source.serving_runtime_id = other.source.serving_runtime_id.clone();
                }
                if target.source.dsh_route.is_none() {
                    target.source.dsh_route = other.source.dsh_route.clone();
                }
                if target.source.discovered_at.is_none() {
                    target.source.discovered_at = other.source.discovered_at;
                }
            }
            let other_models: Vec<ModelCatalogModel> = snap
                .models
                .iter()
                .filter(|row| row.source_id == other_id)
                .cloned()
                .collect();
            snap.models.retain(|row| row.source_id != other_id);
            for mut row in other_models {
                if let Some(existing) = snap.models.iter_mut().find(|candidate| {
                    candidate.source_id == target_id_for_dedupe && candidate.model == row.model
                }) {
                    if row.shown_in_picker && existing.tick_chosen.is_none() {
                        existing.shown_in_picker = true;
                    }
                    continue;
                }
                row.source_id = target_id_for_dedupe.clone();
                snap.models.push(row);
            }
        }
    }
    for raw in &gateway.models {
        let model = raw.trim();
        if model.is_empty()
            || model.chars().count() > 256
            || (facet_platform == "claude"
                && CLAUDE_ALIASES
                    .iter()
                    .any(|alias| alias.eq_ignore_ascii_case(model)))
        {
            continue;
        }
        if let Some(existing) = snap
            .models
            .iter_mut()
            .find(|row| row.source_id == source_id && row.model == model)
        {
            if !existing.agents.iter().any(|agent| agent == facet_platform) {
                existing.agents.push(facet_platform.to_string());
            }
            if existing.tick_chosen.is_none() {
                existing.shown_in_picker = true;
            }
            if existing.missing == Some(true) {
                existing.missing = None;
            }
            continue;
        }
        let id = fresh_id("m_", |candidate| snap.model(candidate).is_some());
        snap.models.push(ModelCatalogModel {
            id,
            source_id: source_id.clone(),
            model: model.to_string(),
            agents: vec![facet_platform.to_string()],
            shown_in_picker: true,
            origin: Some("machine".into()),
            ..Default::default()
        });
    }
}

const CLAUDE_ALIASES: &[&str] = &[
    "default", "auto", "opus", "sonnet", "haiku", "fable", "opusplan",
];

pub(super) fn host_name_of(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
        .unwrap_or_else(|| url.chars().take(64).collect())
}

/// An agent side of a gateway, as the catalog's probe and reach code works
/// with it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeAgent {
    Claude,
    Dsh,
    Codex,
}

impl ProbeAgent {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            "claude" => Some(Self::Claude),
            "dsh" => Some(Self::Dsh),
            "codex" => Some(Self::Codex),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Dsh => "dsh",
            Self::Codex => "codex",
        }
    }

    fn slot_mut(self, view: &mut ReachabilityView) -> &mut ProbeResult {
        match self {
            Self::Claude => &mut view.claude,
            Self::Dsh => &mut view.dsh,
            Self::Codex => view
                .codex
                .get_or_insert_with(|| berry_probe::skipped("no-key")),
        }
    }
}

/// How a gateway is probed for an agent: its address, the protocol that
/// agent speaks (dsh's for dsh, Codex's for codex, the Anthropic one for
/// Claude Code), and a model of the gateway for the one-token request, with
/// the variable the machine's own dsh route reads the key from when the
/// record says so.
pub(super) fn probe_of(
    snap: &Snapshot,
    entry: &SourceEntry,
    agent: &str,
    record: Option<&ModelCatalogMachine>,
) -> ProbeSource {
    let protocol = match agent {
        "dsh" => Some(entry.source.dsh_protocol()),
        "codex" => Some(entry.source.codex_protocol()),
        _ => None,
    };
    ProbeSource {
        id: entry.source.id.clone(),
        base_url: entry.source.base_url.clone(),
        protocol: protocol.map(str::to_string),
        probe_model: snap
            .models
            .iter()
            .find(|model| {
                model.source_id == entry.source.id && model.agents.iter().any(|a| a == agent)
            })
            .map(|model| model.model.clone()),
        dsh_key_env: (agent == "dsh")
            .then(|| dsh_key_env_of(record, &entry.source.id))
            .flatten(),
    }
}

/// The environment variable the machine's own dsh configuration reads a
/// gateway's key from, when its record says so.
pub(super) fn dsh_key_env_of(
    record: Option<&ModelCatalogMachine>,
    source_id: &str,
) -> Option<String> {
    let dsh = record?.dsh.as_ref()?;
    let key_env = |config: &Option<serde_json::Value>| {
        config
            .as_ref()
            .and_then(|config| config.get("apiKeyEnv"))
            .and_then(serde_json::Value::as_str)
            .filter(|name| !name.trim().is_empty())
            .map(str::to_string)
    };
    if dsh.own_source_id.as_deref() == Some(source_id)
        && let Some(name) = key_env(&dsh.own_llm_config)
    {
        return Some(name);
    }
    dsh.own_routes
        .iter()
        .filter(|route| route.source_id.as_deref() == Some(source_id))
        .find_map(|route| key_env(&route.config))
}

#[cfg(test)]
mod collected_gateway_tests {
    use super::*;

    #[test]
    fn a_collected_gateway_files_its_models_and_seals_its_key() {
        let mut snap = Snapshot::default();
        let cipher = KeyCipher::from_secret(Some("test-secret-key"));
        let gateway = CollectedGateway {
            platform: "codex".to_string(),
            channel: "custom".to_string(),
            display_name: Some("custom".to_string()),
            base_url: Some("https://code.example.com/v1".to_string()),
            protocol: Some(CODEX_DEFAULT_PROTOCOL.to_string()),
            api_key: Some("sk-codex".to_string()),
            api_key_env: None,
            models: vec!["gpt-5.5".to_string(), "gpt-5.3-codex".to_string()],
            default_model: Some("gpt-5.5".to_string()),
            extra: BTreeMap::new(),
        };
        let mut gained = Vec::new();
        merge_collected_gateway(&mut snap, "mach-1", &gateway, &cipher, &mut gained);
        assert_eq!(snap.sources.len(), 1);
        let source = &snap.sources[0].source;
        assert_eq!(source.name, "custom");
        assert_eq!(source.serving_runtime_id.as_deref(), Some("mach-1"));
        assert!(source.codex.is_some());
        assert!(source.has_key);
        assert_eq!(gained, vec![source.id.clone()]);
        let sealed = snap.sources[0].sealed_key.as_ref().unwrap();
        assert_eq!(cipher.open(sealed).unwrap(), b"sk-codex");
        assert_eq!(
            snap.models
                .iter()
                .map(|m| m.model.as_str())
                .collect::<Vec<_>>(),
            vec!["gpt-5.5", "gpt-5.3-codex"]
        );
        assert!(
            snap.models
                .iter()
                .all(|m| m.shown_in_picker && m.origin.as_deref() == Some("machine"))
        );
        assert!(
            snap.models
                .iter()
                .all(|m| m.agents == vec!["codex".to_string()])
        );

        // Re-collecting updates the key without duplicating the source or rows.
        let mut again = gateway.clone();
        again.api_key = Some("sk-codex-2".to_string());
        merge_collected_gateway(&mut snap, "mach-2", &again, &cipher, &mut gained);
        assert_eq!(snap.sources.len(), 1);
        assert_eq!(snap.models.len(), 2);
        assert_eq!(
            snap.sources[0].source.serving_runtime_id.as_deref(),
            Some("mach-1")
        );
        let sealed = snap.sources[0].sealed_key.as_ref().unwrap();
        assert_eq!(cipher.open(sealed).unwrap(), b"sk-codex-2");
    }

    #[test]
    fn two_dsh_routes_on_one_gateway_stay_two_channels() {
        let mut snap = Snapshot::default();
        let cipher = KeyCipher::from_secret(Some("test-secret-key"));
        let mut gained = Vec::new();
        for (route, protocol, model) in [
            ("gpt", "openai-responses", "gpt-5.6"),
            ("claude", "anthropic-messages", "glm-5.4"),
        ] {
            let gateway = CollectedGateway {
                platform: "dsh".to_string(),
                channel: route.to_string(),
                display_name: Some(format!("模型网关-{route}")),
                base_url: Some("https://gw.oppoer.example/v1".to_string()),
                protocol: Some(protocol.to_string()),
                api_key: None,
                api_key_env: Some(format!("KEY_{route}")),
                models: vec![model.to_string()],
                default_model: None,
                extra: BTreeMap::new(),
            };
            merge_collected_gateway(&mut snap, "mach-1", &gateway, &cipher, &mut gained);
        }
        assert_eq!(snap.sources.len(), 2);
        assert_eq!(
            snap.sources[0]
                .source
                .dsh
                .as_ref()
                .unwrap()
                .route_name
                .as_deref(),
            Some("gpt")
        );
        assert_eq!(
            snap.sources[1]
                .source
                .dsh
                .as_ref()
                .unwrap()
                .route_name
                .as_deref(),
            Some("claude")
        );
        assert_eq!(
            snap.sources[1]
                .source
                .dsh
                .as_ref()
                .unwrap()
                .protocol
                .as_deref(),
            Some("anthropic-messages")
        );
        assert_eq!(snap.models.len(), 2);
    }

    #[test]
    fn collecting_the_same_dsh_route_merges_the_catalog_duplicates_into_the_oldest_source() {
        let mut snap = Snapshot::default();
        let cipher = KeyCipher::from_secret(Some("test-secret-key"));
        let mut gained = Vec::new();
        let make_source = |id: &str, created_at: i64| SourceEntry {
            source: ModelCatalogSource {
                id: id.to_string(),
                name: "模型网关-agy".to_string(),
                base_url: "https://llm-gateway.oppoer.example/v1beta".to_string(),
                dsh_route: Some("gateway-copy".to_string()),
                dsh: Some(CatalogSourceDsh {
                    route_name: Some("模型网关-agy".to_string()),
                    protocol: Some("google-generative-ai".to_string()),
                    ..Default::default()
                }),
                discovered_at: Some(created_at),
                ..Default::default()
            },
            sealed_key: Some(Arc::new(cipher.seal(b"sk-agy").unwrap())),
            created_at,
        };
        snap.sources.push(make_source("src_old00000", 100));
        snap.sources.push(make_source("src_new00000", 200));
        for (id, source_id) in [("m_1", "src_old00000"), ("m_2", "src_new00000")] {
            snap.models.push(ModelCatalogModel {
                id: id.to_string(),
                source_id: source_id.to_string(),
                model: "gemini-4-neon".to_string(),
                agents: vec!["dsh".into()],
                shown_in_picker: true,
                origin: Some("machine".into()),
                ..Default::default()
            });
        }
        let gateway = CollectedGateway {
            platform: "dsh".to_string(),
            channel: "gateway-copy".to_string(),
            display_name: Some("模型网关-agy".to_string()),
            base_url: Some("https://llm-gateway.oppoer.example/v1beta".to_string()),
            protocol: Some("google-generative-ai".to_string()),
            api_key: Some("sk-agy".to_string()),
            api_key_env: Some("CC_SWITCH_DSH_AGY".to_string()),
            models: vec![
                "gemini-3.1-flash-lite-preview".to_string(),
                "gemini-4-hydrogen".to_string(),
                "gemini-4-neon".to_string(),
            ],
            default_model: None,
            extra: BTreeMap::new(),
        };
        merge_collected_gateway(&mut snap, "mach-1", &gateway, &cipher, &mut gained);
        assert_eq!(snap.sources.len(), 1, "the duplicate source is folded away");
        let source = &snap.sources[0].source;
        assert_eq!(source.id, "src_old00000", "the oldest source id stays");
        assert!(
            source.dsh_former_ids.iter().any(|id| id == "src_new00000"),
            "the folded-away id stays resolvable: {:?}",
            source.dsh_former_ids
        );
        assert_eq!(source.serving_runtime_id.as_deref(), Some("mach-1"));
        assert_eq!(
            snap.models
                .iter()
                .filter(|row| row.source_id == "src_old00000")
                .count(),
            3
        );
        assert!(
            snap.models
                .iter()
                .all(|row| row.source_id == "src_old00000")
        );
    }

    #[test]
    fn same_url_and_protocol_but_different_dsh_channels_are_not_folded() {
        let mut snap = Snapshot::default();
        let cipher = KeyCipher::from_secret(Some("test-secret-key"));
        let mut gained = Vec::new();
        for (channel, name, model) in [
            ("gateway", "模型网关-gpt", "gpt-5.6"),
            ("gateway-ms", "模型网关-微软gpt", "gpt-5.5"),
        ] {
            let gateway = CollectedGateway {
                platform: "dsh".to_string(),
                channel: channel.to_string(),
                display_name: Some(name.to_string()),
                base_url: Some("https://gw.oppoer.example/v1".to_string()),
                protocol: Some("openai-responses".to_string()),
                api_key: Some("sk-shared".to_string()),
                api_key_env: None,
                models: vec![model.to_string()],
                default_model: None,
                extra: BTreeMap::new(),
            };
            merge_collected_gateway(&mut snap, "mach-1", &gateway, &cipher, &mut gained);
            assert!(snap.sources.iter().any(|entry| {
                entry.source.dsh_route.as_deref() == Some(channel) && entry.source.name == name
            }));
        }
        assert_eq!(snap.sources.len(), 2, "both channels stay");
        assert_eq!(snap.models.len(), 2);
    }
}
