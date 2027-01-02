//! Source lifecycle of the model catalog (Track 3-C): create, update,
//! disable/enable, keys, and delete. Kept in its own module so the catalog
//! core stays within the architecture line ratchet and the lifecycle rules
//! (validation, key clearing, facet invariants) live in one place.

use std::collections::BTreeMap;
use std::sync::Arc;

use berry_protocol::{
    CODEX_DEFAULT_PROTOCOL, CatalogSourceClaude, CatalogSourceCodex, CatalogSourceDsh,
    CreateModelCatalogSourceRequest, DSH_PROTOCOLS, ModelCatalogModel, ModelCatalogSource,
    RELAY_AGENTS, UpdateModelCatalogSourceRequest, normalize_gateway_url,
};
use serde_json::json;

use super::{
    CatalogError, ModelCatalog, Snapshot, SourceEntry, fresh_id, machines_holding, now_ms,
};

impl ModelCatalog {
    /// `POST /api/v1/model-catalog/sources` (Track 3-C): create a gateway from
    /// the owner's tooling (or an external conversion engine) with its facets,
    /// an optional sealed key and optional initial picker models.
    pub async fn create_source(
        &self,
        req: CreateModelCatalogSourceRequest,
    ) -> Result<ModelCatalogSource, CatalogError> {
        let name = req.name.trim();
        if name.is_empty() || name.chars().count() > 64 {
            return Err(CatalogError::BadRequest(
                "name must be 1-64 characters".into(),
            ));
        }
        let base_url = canonical_gateway_url(&req.base_url)?;
        let normalized = normalize_gateway_url(&base_url);
        let relay_machine_id = req
            .relay_machine_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let serving_runtime_id = req
            .serving_runtime_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let mut claude = req.claude;
        if let Some(facet) = claude.as_mut() {
            normalize_claude_facet(facet)?;
        }
        let dsh = validate_dsh_facet(req.dsh)?;
        let codex = validate_codex_facet(req.codex)?;
        if claude.is_none() && dsh.is_none() && codex.is_none() {
            return Err(CatalogError::BadRequest(
                "a gateway needs at least one of claude, dsh or codex".into(),
            ));
        }
        let mut models: Vec<String> = Vec::new();
        for raw in &req.models {
            let model = raw.trim();
            if model.is_empty() || model.chars().count() > 256 {
                return Err(CatalogError::BadRequest(
                    "each model must be 1-256 characters".into(),
                ));
            }
            if !models.iter().any(|known| known == model) {
                models.push(model.to_string());
            }
        }
        if models.len() > 2000 {
            return Err(CatalogError::BadRequest(
                "at most 2000 models may be listed at once".into(),
            ));
        }
        let key = req
            .key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty());
        if let Some(key) = key {
            if key.chars().count() > 4096 {
                return Err(CatalogError::BadRequest(
                    "key must be 1-4096 characters".into(),
                ));
            }
            if !self.cipher.is_configured() {
                return Err(CatalogError::conflict(
                    "no-secret",
                    "The hub holds no secret to seal a key with (BERRY_SECRET_KEY); set one and restart the hub first",
                ));
            }
        }
        let cipher = self.cipher.clone();
        let disabled = req.disabled;
        let (_, source) = self
            .mutate(|snap| {
                if let Some(machine_id) = relay_machine_id.as_deref()
                    && !snap
                        .machines
                        .iter()
                        .any(|machine| machine.machine_id == machine_id)
                {
                    return Err(CatalogError::BadRequest(format!(
                        "relayMachineId {machine_id} names no machine in the catalog"
                    )));
                }
                if let Some(machine_id) = serving_runtime_id.as_deref()
                    && !snap
                        .machines
                        .iter()
                        .any(|machine| machine.machine_id == machine_id)
                {
                    return Err(CatalogError::BadRequest(format!(
                        "servingRuntimeId {machine_id} names no machine in the catalog"
                    )));
                }
                if snap.sources.iter().any(|other| other.source.name == name) {
                    return Err(CatalogError::conflict(
                        "name-taken",
                        format!("Another gateway is named \"{name}\" already"),
                    ));
                }
                if let Some(other) = snap.sources.iter().find(|other| {
                    normalize_gateway_url(&other.source.base_url) == normalized
                        && other.source.relay_machine_id == relay_machine_id
                }) {
                    return Err(CatalogError::conflict(
                        "gateway-exists",
                        format!("Another gateway already has the address {normalized}"),
                    )
                    .with_details(json!({"sourceId": other.source.id})));
                }
                let id = fresh_id("src_", |candidate| {
                    snap.sources
                        .iter()
                        .any(|entry| entry.source.id == candidate)
                });
                let backup_source_id = resolve_backup(snap, None, req.backup_source_id.as_deref())?;
                let sealed = key
                    .map(|key| cipher.seal(key.as_bytes()))
                    .transpose()
                    .map_err(|_| CatalogError::Unavailable("the key could not be sealed".into()))?
                    .map(Arc::new);
                let agents: Vec<String> = RELAY_AGENTS
                    .iter()
                    .filter(|agent| match **agent {
                        "claude" => claude.is_some(),
                        "dsh" => dsh.is_some(),
                        "codex" => codex.is_some(),
                        _ => false,
                    })
                    .map(|agent| (*agent).to_string())
                    .collect();
                let source = ModelCatalogSource {
                    id: id.clone(),
                    name: name.to_string(),
                    base_url: base_url.clone(),
                    machine_id: None,
                    relay_machine_id,
                    serving_runtime_id,
                    former_ids: Vec::new(),
                    claude_former_ids: Vec::new(),
                    dsh_former_ids: Vec::new(),
                    dsh_route: None,
                    claude: claude.clone(),
                    dsh: dsh.clone(),
                    codex: codex.clone(),
                    disabled,
                    discovered_at: Some(now_ms()),
                    has_key: sealed.is_some(),
                    backup_source_id,
                    extra: BTreeMap::new(),
                };
                snap.sources.push(SourceEntry {
                    source: source.clone(),
                    sealed_key: sealed,
                    created_at: now_ms(),
                });
                for model in &models {
                    let row_id = fresh_id("m_", |candidate| snap.model(candidate).is_some());
                    snap.models.push(ModelCatalogModel {
                        id: row_id,
                        source_id: id.clone(),
                        model: model.clone(),
                        agents: agents.clone(),
                        shown_in_picker: true,
                        tick_chosen: Some(true),
                        origin: Some("manual".into()),
                        ..Default::default()
                    });
                }
                Ok(source)
            })
            .await?;
        Ok(source)
    }

    /// `PATCH /api/v1/model-catalog/sources/{id}`: rename, readdress, set
    /// the fast model or the 1M flag.
    pub async fn update_source(
        &self,
        id: &str,
        req: UpdateModelCatalogSourceRequest,
    ) -> Result<ModelCatalogSource, CatalogError> {
        let (_, source) = self
            .mutate(|snap| {
                let index = snap
                    .sources
                    .iter()
                    .position(|entry| entry.source.id == id)
                    .ok_or_else(|| CatalogError::NotFound(format!("no gateway {id}")))?;
                let mut renamed: Option<String> = None;
                if let Some(name) = &req.name {
                    let name = name.trim();
                    if name.is_empty() || name.chars().count() > 64 {
                        return Err(CatalogError::BadRequest(
                            "name must be 1-64 characters".into(),
                        ));
                    }
                    if snap
                        .sources
                        .iter()
                        .any(|other| other.source.id != id && other.source.name == name)
                    {
                        return Err(CatalogError::conflict(
                            "name-taken",
                            format!("Another gateway is named \"{name}\" already"),
                        ));
                    }
                    renamed = Some(name.to_string());
                }
                let next_relay_machine = match &req.relay_machine_id {
                    Some(Some(value)) => {
                        let machine_id = value.trim();
                        if machine_id.is_empty() {
                            // An empty value clears the pin, like create's
                            // empty string meaning "not pinned".
                            Some(None)
                        } else if !snap
                            .machines
                            .iter()
                            .any(|machine| machine.machine_id == machine_id)
                        {
                            return Err(CatalogError::BadRequest(format!(
                                "relayMachineId {machine_id} names no machine in the catalog"
                            )));
                        } else {
                            Some(Some(machine_id.to_string()))
                        }
                    }
                    Some(None) => Some(None),
                    None => None,
                };
                let next_serving_runtime = match &req.serving_runtime_id {
                    Some(Some(value)) => {
                        let machine_id = value.trim();
                        if machine_id.is_empty() {
                            Some(None)
                        } else if !snap
                            .machines
                            .iter()
                            .any(|machine| machine.machine_id == machine_id)
                        {
                            return Err(CatalogError::BadRequest(format!(
                                "servingRuntimeId {machine_id} names no machine in the catalog"
                            )));
                        } else {
                            Some(Some(machine_id.to_string()))
                        }
                    }
                    Some(None) => Some(None),
                    None => None,
                };
                let effective_relay_machine = match &next_relay_machine {
                    Some(Some(machine_id)) => Some(machine_id.as_str()),
                    Some(None) => None,
                    None => snap.sources[index].source.relay_machine_id.as_deref(),
                };
                let readdressed = match &req.base_url {
                    Some(base_url) => Some(canonical_gateway_url(base_url)?),
                    None => None,
                };
                let effective_base = readdressed
                    .clone()
                    .unwrap_or_else(|| snap.sources[index].source.base_url.clone());
                let normalized = normalize_gateway_url(&effective_base);
                if let Some(other) = snap.sources.iter().find(|other| {
                    other.source.id != id
                        && normalize_gateway_url(&other.source.base_url) == normalized
                        && other.source.relay_machine_id.as_deref() == effective_relay_machine
                }) {
                    return Err(CatalogError::conflict(
                        "gateway-exists",
                        format!("Another gateway already has the address {normalized}"),
                    )
                    .with_details(json!({"sourceId": other.source.id})));
                }
                if let Some(next) = next_relay_machine.clone() {
                    // Changing the relay target can redirect a sealed key to
                    // another machine: forget it, like readdressing does.
                    let current = snap.sources[index].source.relay_machine_id.as_deref();
                    if current != next.as_deref() {
                        snap.sources[index].sealed_key = None;
                        snap.sources[index].source.has_key = false;
                    }
                }
                let next_backup = match &req.backup_source_id {
                    Some(raw) => Some(resolve_backup(snap, Some(id), raw.as_deref())?),
                    None => None,
                };
                let entry = &mut snap.sources[index];
                if let Some(name) = renamed {
                    entry.source.name = name;
                }
                if let Some(base_url) = readdressed {
                    // T1-3 security: redirecting an existing gateway to a new
                    // URL clears any stored provider key so a previously sealed
                    // key can never be exfiltrated to another host.
                    if normalize_gateway_url(&entry.source.base_url)
                        != normalize_gateway_url(&base_url)
                    {
                        entry.sealed_key = None;
                        entry.source.has_key = false;
                    }
                    entry.source.base_url = base_url;
                }
                if let Some(next) = next_relay_machine {
                    entry.source.relay_machine_id = next;
                }
                if let Some(next) = next_serving_runtime {
                    entry.source.serving_runtime_id = next;
                }
                if let Some(next) = next_backup {
                    entry.source.backup_source_id = next;
                }
                if let Some(disabled) = req.disabled {
                    entry.source.disabled = disabled;
                }
                if let Some(patch) = &req.claude {
                    match patch {
                        Some(facet) => {
                            let mut facet = facet.clone();
                            normalize_claude_facet(&mut facet)?;
                            entry.source.claude = Some(facet);
                        }
                        None => entry.source.claude = None,
                    }
                }
                if let Some(patch) = &req.dsh {
                    match patch {
                        Some(facet) => {
                            let facet = facet.clone();
                            entry.source.dsh = validate_dsh_facet(Some(facet))?;
                        }
                        None => entry.source.dsh = None,
                    }
                }
                if let Some(patch) = &req.codex {
                    match patch {
                        Some(facet) => {
                            let facet = facet.clone();
                            entry.source.codex = validate_codex_facet(Some(facet))?;
                        }
                        None => entry.source.codex = None,
                    }
                }
                if entry.source.claude.is_none()
                    && entry.source.dsh.is_none()
                    && entry.source.codex.is_none()
                {
                    return Err(CatalogError::BadRequest(
                        "a gateway needs at least one of claude, dsh or codex".into(),
                    ));
                }
                if let Some(claude) = entry.source.claude.as_mut() {
                    if let Some(fast_model) = &req.fast_model {
                        claude.fast_model = fast_model
                            .as_deref()
                            .map(str::trim)
                            .filter(|fast| !fast.is_empty())
                            .map(str::to_string);
                    }
                    if let Some(context_1m) = req.context_1m {
                        claude.context_1m = context_1m;
                    }
                }
                let source = entry.source.clone();
                // Facet changes change which agents can use every model of
                // this gateway; keep the model rows in step instead of
                // leaving removed agents listed on them.
                let agents: Vec<String> = RELAY_AGENTS
                    .iter()
                    .filter(|agent| source.serves(agent))
                    .map(|agent| (*agent).to_string())
                    .collect();
                for model in &mut snap.models {
                    if model.source_id == id {
                        model.agents = agents.clone();
                    }
                }
                Ok(source)
            })
            .await?;
        Ok(source)
    }

    /// Keep a key the hub was handed for a gateway (sealed), in place of
    /// whatever it held — for a gateway no machine on this hub holds a key
    /// for, as one whose key lives on a machine still on another hub. Says
    /// whether the hub held a key before.
    pub async fn set_source_key(&self, id: &str, key: &str) -> Result<bool, CatalogError> {
        let key = key.trim();
        if key.is_empty() || key.chars().count() > 4096 {
            return Err(CatalogError::BadRequest(
                "key must be 1-4096 characters".into(),
            ));
        }
        if !self.cipher.is_configured() {
            return Err(CatalogError::conflict(
                "no-secret",
                "The hub holds no secret to seal a key with (BERRY_SECRET_KEY); set one and restart the hub first",
            ));
        }
        let cipher = self.cipher.clone();
        let (_, had_key) = self
            .mutate(|snap| {
                let entry = snap
                    .sources
                    .iter_mut()
                    .find(|entry| entry.source.id == id)
                    .ok_or_else(|| CatalogError::NotFound(format!("no gateway {id}")))?;
                let sealed = cipher
                    .seal(key.as_bytes())
                    .map_err(|_| CatalogError::Unavailable("the key could not be sealed".into()))?;
                let had_key = entry.holds_key();
                entry.sealed_key = Some(Arc::new(sealed));
                entry.source.has_key = true;
                Ok(had_key)
            })
            .await?;
        Ok(had_key)
    }

    /// Forget the key the hub held for a gateway: its sessions reach it
    /// again only through a machine that holds a key for it. Says whether
    /// the hub held one.
    pub async fn clear_source_key(&self, id: &str) -> Result<bool, CatalogError> {
        let (_, had_key) = self
            .mutate(|snap| {
                let entry = snap
                    .sources
                    .iter_mut()
                    .find(|entry| entry.source.id == id)
                    .ok_or_else(|| CatalogError::NotFound(format!("no gateway {id}")))?;
                let had_key = entry.holds_key();
                entry.sealed_key = None;
                entry.source.has_key = false;
                Ok(had_key)
            })
            .await?;
        Ok(had_key)
    }

    pub async fn delete_source(&self, id: &str) -> Result<(), CatalogError> {
        self.mutate(|snap| {
            snap.sources
                .iter()
                .find(|entry| entry.source.id == id)
                .ok_or_else(|| CatalogError::NotFound(format!("no gateway {id}")))?;
            let holders = machines_holding(snap, id);
            if !holders.is_empty() {
                return Err(CatalogError::conflict(
                    "gateway-in-use",
                    format!(
                        "This gateway's key is held by {}: have those machines use another address (or forget them) before deleting it",
                        holders.join(", ")
                    ),
                )
                .with_details(json!({ "machines": holders })));
            }
            snap.sources.retain(|entry| entry.source.id != id);
            // A deleted backup leaves no dangling pointer: the gateways
            // that named it simply have none until they are given another.
            for entry in &mut snap.sources {
                if entry.source.backup_source_id.as_deref() == Some(id) {
                    entry.source.backup_source_id = None;
                }
            }
            snap.models.retain(|model| model.source_id != id);
            Ok(())
        })
        .await?;
        Ok(())
    }
}

/// Resolve a requested backup gateway id for `own` (`None` while creating):
/// an empty value clears it; otherwise it must name an existing gateway,
/// not the gateway itself, and not close a backup loop.
fn resolve_backup(
    snap: &Snapshot,
    own: Option<&str>,
    raw: Option<&str>,
) -> Result<Option<String>, CatalogError> {
    let Some(id) = raw.map(str::trim).filter(|id| !id.is_empty()) else {
        return Ok(None);
    };
    if !snap.sources.iter().any(|entry| entry.source.id == id) {
        return Err(CatalogError::BadRequest(format!(
            "backupSourceId {id} names no gateway in the catalog"
        )));
    }
    if own == Some(id) {
        return Err(CatalogError::BadRequest(
            "a gateway cannot be its own backup".into(),
        ));
    }
    if let Some(own) = own {
        let mut cursor = Some(id);
        let mut steps = 0usize;
        let limit = snap.sources.len() + 1;
        while let Some(current) = cursor {
            if current == own {
                return Err(CatalogError::BadRequest(
                    "backupSourceId would create a backup loop".into(),
                ));
            }
            steps += 1;
            if steps > limit {
                break;
            }
            cursor = snap
                .sources
                .iter()
                .find(|entry| entry.source.id == current)
                .and_then(|entry| entry.source.backup_source_id.as_deref());
        }
    }
    Ok(Some(id.to_string()))
}

fn canonical_gateway_url(url: &str) -> Result<String, CatalogError> {
    let trimmed = url.trim();
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| CatalogError::BadRequest("baseUrl must be an http(s) URL".into()))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(CatalogError::BadRequest(
            "baseUrl must be an http(s) URL".into(),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CatalogError::BadRequest(
            "baseUrl must not carry credentials".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Normalize and validate a Claude Code facet (empty auth var defaults to
/// `ANTHROPIC_AUTH_TOKEN`; only the two variables Claude Code reads it from).
fn normalize_claude_facet(facet: &mut CatalogSourceClaude) -> Result<(), CatalogError> {
    let name = facet.auth_env_name.trim();
    let name = if name.is_empty() {
        "ANTHROPIC_AUTH_TOKEN"
    } else {
        name
    };
    if name != "ANTHROPIC_AUTH_TOKEN" && name != "ANTHROPIC_API_KEY" {
        return Err(CatalogError::BadRequest(
            "claude.authEnvName must be ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY".into(),
        ));
    }
    facet.auth_env_name = name.to_string();
    facet.fast_model = facet
        .fast_model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_string);
    Ok(())
}

/// Validate a dsh facet's protocol against the four dsh speaks.
fn validate_dsh_facet(
    facet: Option<CatalogSourceDsh>,
) -> Result<Option<CatalogSourceDsh>, CatalogError> {
    let Some(mut facet) = facet else {
        return Ok(None);
    };
    facet.protocol = match facet
        .protocol
        .as_deref()
        .map(str::trim)
        .filter(|protocol| !protocol.is_empty())
    {
        Some(protocol) if DSH_PROTOCOLS.contains(&protocol) => Some(protocol.to_string()),
        Some(protocol) => {
            return Err(CatalogError::BadRequest(format!(
                "dsh.protocol must be one of {} (got {protocol})",
                DSH_PROTOCOLS.join(", ")
            )));
        }
        None => None,
    };
    facet.route_name = facet
        .route_name
        .as_deref()
        .map(str::trim)
        .filter(|route| !route.is_empty())
        .map(str::to_string);
    Ok(Some(facet))
}

/// Validate a Codex facet: Codex 0.180 speaks Responses only.
fn validate_codex_facet(
    facet: Option<CatalogSourceCodex>,
) -> Result<Option<CatalogSourceCodex>, CatalogError> {
    let Some(mut facet) = facet else {
        return Ok(None);
    };
    facet.protocol = match facet
        .protocol
        .as_deref()
        .map(str::trim)
        .filter(|protocol| !protocol.is_empty())
    {
        Some(protocol) if protocol == CODEX_DEFAULT_PROTOCOL => Some(protocol.to_string()),
        Some(protocol) => {
            return Err(CatalogError::BadRequest(format!(
                "codex.protocol must be {CODEX_DEFAULT_PROTOCOL} (got {protocol}; Codex CLI speaks Responses only)"
            )));
        }
        None => None,
    };
    Ok(Some(facet))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot_with(specs: &[(&str, Option<&str>)]) -> Snapshot {
        let sources = specs
            .iter()
            .map(|(id, backup)| SourceEntry {
                source: ModelCatalogSource {
                    id: (*id).to_string(),
                    name: (*id).to_string(),
                    base_url: "https://gw.example.com".to_string(),
                    backup_source_id: backup.map(str::to_string),
                    ..Default::default()
                },
                sealed_key: None,
                created_at: 0,
            })
            .collect();
        Snapshot {
            sources,
            ..Snapshot::default()
        }
    }

    #[test]
    fn backup_resolution_accepts_none_and_rejects_missing_self_and_loops() {
        let snap = snapshot_with(&[
            ("src_a", Some("src_b")),
            ("src_b", Some("src_c")),
            ("src_c", None),
        ]);
        assert_eq!(resolve_backup(&snap, Some("src_a"), None).unwrap(), None);
        assert_eq!(
            resolve_backup(&snap, Some("src_a"), Some("  ")).unwrap(),
            None
        );
        assert_eq!(
            resolve_backup(&snap, Some("src_a"), Some("src_c")).unwrap(),
            Some("src_c".to_string())
        );
        assert_eq!(
            resolve_backup(&snap, None, Some("src_a")).unwrap(),
            Some("src_a".to_string())
        );
        for (own, raw, needle) in [
            (Some("src_a"), "src_missing", "names no gateway"),
            (Some("src_a"), "src_a", "its own backup"),
            (Some("src_c"), "src_a", "backup loop"),
        ] {
            let err = resolve_backup(&snap, own, Some(raw)).unwrap_err();
            assert!(
                matches!(err, CatalogError::BadRequest(ref message) if message.contains(needle)),
                "expected {needle} in {err}"
            );
        }
    }
}
