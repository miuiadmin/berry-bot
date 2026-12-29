//! The model catalog service (E-07, E-08, H-12).
//!
//! The catalog — the gateways with their keys, their models, and what each
//! machine uses for each agent — lives in memory as one [`Snapshot`] and is
//! written whole-record to the store whenever a change is made (a change
//! bumps the revision, so pickers refetch; a re-read that finds nothing new
//! does not). Every mutation goes through [`ModelCatalog::mutate`], which
//! persists first and swaps the snapshot only once the store has it.
//!
//! Keys: the hub holds a gateway's key sealed ([`crate::model_keys`]); a
//! machine's runner hands its keys up when the hub reads its setup
//! (`hub.collect`), and nothing ever sends a key down to a machine. A session
//! reaches a gateway through the hub's relay with a token minted here for
//! exactly the gateways its launch plan names ([`ModelCatalog::session_launch`]).
//!
//! The plan itself is built in [`plan`].

pub mod codex_plan;
pub mod plan;

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use berry_probe::Prober;
use berry_protocol::{
    CLAUDE_LAUNCH_ENV_KEYS, CatalogSourceClaude, CollectModelSetupResponse, CollectedClaudeSetup,
    DSH_DEFAULT_PROTOCOL, MachineAgentView, MachineClaude, MachineReadError,
    ModelCallAuditResponse, ModelCatalogGroupView, ModelCatalogMachine, ModelCatalogMachineStatus,
    ModelCatalogModel, ModelCatalogSource, ModelCatalogStatusResponse, ModelCatalogView,
    ModelLaunchPlan, ProbeModelSourcesRequest, ProbeModelSourcesResponse, ProbeResult, ProbeSource,
    RELAY_AGENTS, RELAY_AUDIT_DAYS, RELAY_TOKEN_IDLE_MS, ReachabilityView, RelayGrant,
    UpdateModelCatalogModelRequest, UpdateModelCatalogSourceRequest, is_loopback_gateway,
    normalize_gateway_url, strip_claude_1m_suffix,
};
use berry_store::{
    CatalogData, CatalogMachineRow, CatalogModelRow, CatalogSourceRow, CatalogState, MachineRow,
    NewRelayToken, RelayTokenRow, Store,
};
use futures_util::StreamExt;
use rand::RngCore;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, RwLock};

use crate::model_keys::KeyCipher;
use plan::{CatalogPlan, PlanInput, Purpose};

/// A gateway with its sealed key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceEntry {
    pub source: ModelCatalogSource,
    /// The gateway's key, sealed; `None` when the hub holds none.
    pub sealed_key: Option<Arc<Vec<u8>>>,
    pub created_at: i64,
}

impl SourceEntry {
    pub fn holds_key(&self) -> bool {
        self.sealed_key.is_some()
    }
}

/// The whole catalog as the hub works with it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Snapshot {
    pub revision: i64,
    pub updated_at: i64,
    pub disabled: bool,
    /// Why the catalog as stored cannot be read (a key that does not open
    /// under the configured secret). The hub then runs without a catalog —
    /// sessions go on, on what each machine has — and says so here.
    pub broken: Option<String>,
    /// Machines the owner forgot while they were away: not listed until
    /// they are back.
    pub forgotten: Vec<String>,
    pub sources: Vec<SourceEntry>,
    pub models: Vec<ModelCatalogModel>,
    pub machines: Vec<CatalogMachineRow>,
}

impl Snapshot {
    pub fn machine(&self, machine_id: &str) -> Option<&ModelCatalogMachine> {
        self.machines
            .iter()
            .find(|machine| machine.machine_id == machine_id)
            .map(|machine| &machine.record)
    }

    pub fn model(&self, id: &str) -> Option<&ModelCatalogModel> {
        self.models.iter().find(|model| model.id == id)
    }
}

/// A change the hub could not make, with what to answer the page.
#[derive(Debug, thiserror::Error)]
pub enum CatalogError {
    /// 503: the hub cannot do it now.
    #[error("{0}")]
    Unavailable(String),
    /// 409: refused because of what the catalog holds. `code` is the page's
    /// word for it (`gateway-in-use`); `details` is what it shows beside.
    #[error("{message}")]
    Conflict {
        code: String,
        message: String,
        details: serde_json::Value,
    },
    /// 404.
    #[error("{0}")]
    NotFound(String),
    /// 400.
    #[error("{0}")]
    BadRequest(String),
    #[error("database error: {0}")]
    Db(#[from] berry_store::StoreError),
}

impl CatalogError {
    pub fn conflict(code: &str, message: impl Into<String>) -> Self {
        Self::Conflict {
            code: code.to_string(),
            message: message.into(),
            details: serde_json::Value::Null,
        }
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        if let Self::Conflict { details: slot, .. } = &mut self {
            *slot = details;
        }
        self
    }
}

/// Tokens at most per session; beyond it the least recently used go.
const TOKENS_PER_SESSION: usize = 8;
/// Newest calls the settings page lists.
const CALLS_PAGE: i64 = 500;
/// How long a session's token is left untouched between two calls before its
/// last use is written down again (the relay would otherwise write per call).
const TOUCH_EVERY_MS: i64 = 60_000;

/// The newest token of a session, as minted (only the hash is stored).
#[derive(Debug, Clone)]
struct MintedToken {
    token: String,
    gateways: Vec<String>,
    machine_id: String,
}

pub struct ModelCatalog {
    store: Store,
    cipher: Arc<KeyCipher>,
    public_url: Option<String>,
    inner: RwLock<Arc<Snapshot>>,
    /// The newest token of each live session, for re-use while it covers
    /// what is asked (lost on restart; the stored hashes stay good).
    minted: Mutex<HashMap<String, MintedToken>>,
    /// What the last probe from each machine said about each gateway. Kept in
    /// memory only, as the old hub kept it: read again when a machine
    /// connects, every ten minutes while it is up, and whenever the owner
    /// asks; a machine away for ten minutes is forgotten, so an id that
    /// comes back is probed anew.
    reachability: Mutex<Reachability>,
    prober: Prober,
}

#[derive(Default)]
struct Reachability {
    by_machine: HashMap<String, BTreeMap<String, ReachabilityView>>,
    offline_since: HashMap<String, i64>,
    /// The machines whose probes are under way right now.
    probing: std::collections::HashSet<String>,
}

/// How long a machine's probes are trusted.
pub(crate) const PROBE_EVERY_MS: i64 = 10 * 60_000;
/// Probes sent to gateways at once.
const PROBE_CONCURRENCY: usize = 4;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn random_id(prefix: &str) -> String {
    let mut bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    format!("{prefix}{}", hex::encode(bytes))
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

impl ModelCatalog {
    /// An empty catalog over `store`; [`Self::load_from_store`] fills it.
    pub fn new(
        store: Store,
        cipher: Arc<KeyCipher>,
        public_url: Option<String>,
    ) -> Result<Self, CatalogError> {
        Ok(Self {
            store,
            cipher,
            public_url: public_url.map(|url| url.trim().trim_end_matches('/').to_string()),
            inner: RwLock::new(Arc::new(Snapshot::default())),
            minted: Mutex::new(HashMap::new()),
            reachability: Mutex::new(Reachability::default()),
            prober: Prober::new(Duration::from_secs(8)).map_err(CatalogError::Unavailable)?,
        })
    }

    /// Load the catalog, checking that every stored key opens under the
    /// configured secret (a hub started with another secret must not serve
    /// keys it cannot read).
    pub async fn load_from_store(&self) -> Result<(), CatalogError> {
        let mut guard = self.inner.write().await;
        let stored = self.store.catalog_state().await?;
        *guard = Arc::new(self.read_checked(stored.as_ref()).await?);
        Ok(())
    }

    /// Take what another writer stored — the importer, while the old hub's
    /// catalog is brought over — when it is newer than what this hub holds.
    /// One row is read between writes; the write lock is held from the
    /// reading to the swapping, so no change of this hub's is lost to it.
    pub async fn reload_if_stored_newer(&self) -> Result<bool, CatalogError> {
        let mut guard = self.inner.write().await;
        let Some(stored) = self.store.catalog_state().await? else {
            return Ok(false);
        };
        if stored.updated_at <= guard.updated_at {
            return Ok(false);
        }
        let snapshot = self.read_checked(Some(&stored)).await?;
        tracing::info!(
            revision = snapshot.revision,
            sources = snapshot.sources.len(),
            models = snapshot.models.len(),
            broken = snapshot.broken.is_some(),
            "model catalog reloaded: another writer stored a newer one"
        );
        *guard = Arc::new(snapshot);
        Ok(true)
    }

    /// The catalog as stored under `stored` (its revision row), keys
    /// checked. A key that does not open is not an error here: the hub runs
    /// without a catalog and says why.
    async fn read_checked(&self, stored: Option<&CatalogState>) -> Result<Snapshot, CatalogError> {
        match self.read_from_store().await {
            Ok(snapshot) => Ok(snapshot),
            Err(err @ CatalogError::Unavailable(_)) => {
                tracing::error!(error = %err, "the model catalog cannot be read; running without one");
                Ok(Snapshot {
                    revision: stored.map_or(1, |state| state.revision),
                    // At the stored stamp, so that the next look is at the
                    // next write, not at this one again.
                    updated_at: stored.map_or(0, |state| state.updated_at),
                    disabled: stored.is_some_and(|state| state.disabled),
                    broken: Some(err.to_string()),
                    forgotten: stored
                        .map(|state| state.forgotten.clone())
                        .unwrap_or_default(),
                    ..Snapshot::default()
                })
            }
            Err(err) => Err(err),
        }
    }

    /// The catalog as stored, keys checked; the caller swaps it in.
    async fn read_from_store(&self) -> Result<Snapshot, CatalogError> {
        let CatalogData {
            state,
            sources,
            models,
            machines,
        } = self.store.load_catalog().await?;
        let mut entries = Vec::with_capacity(sources.len());
        for row in sources {
            if let Some(sealed) = &row.api_key_enc
                && self.cipher.open(sealed).is_err()
            {
                return Err(CatalogError::Unavailable(format!(
                    "the key of gateway {} cannot be opened: set BERRY_SECRET_KEY to the secret that sealed the catalog",
                    row.source.id
                )));
            }
            entries.push(SourceEntry {
                source: row.source,
                sealed_key: row.api_key_enc.map(Arc::new),
                created_at: row.created_at,
            });
        }
        Ok(Snapshot {
            revision: state.as_ref().map(|s| s.revision).unwrap_or(1),
            updated_at: state.as_ref().map(|s| s.updated_at).unwrap_or(0),
            disabled: state.as_ref().is_some_and(|s| s.disabled),
            broken: None,
            forgotten: state
                .as_ref()
                .map(|s| s.forgotten.clone())
                .unwrap_or_default(),
            sources: entries,
            models: models.into_iter().map(|row| row.model).collect(),
            machines,
        })
    }

    pub async fn snapshot(&self) -> Arc<Snapshot> {
        self.inner.read().await.clone()
    }

    pub fn cipher(&self) -> &KeyCipher {
        &self.cipher
    }

    /// `<public url>/api/v1/relay`: what a session's agent is pointed at.
    pub fn relay_url_base(&self) -> Option<String> {
        self.public_url
            .as_ref()
            .map(|url| format!("{url}/api/v1/relay"))
    }

    /// The sealed key of a gateway, opened for the moment of a call.
    pub fn open_key(&self, snapshot: &Snapshot, source_id: &str) -> Option<Vec<u8>> {
        let sealed = snapshot
            .sources
            .iter()
            .find(|entry| entry.source.id == source_id)?
            .sealed_key
            .as_ref()?;
        self.cipher.open(sealed).ok()
    }

    /// Apply a change: persist what differs, bump the revision when content
    /// changed, then swap the snapshot.
    async fn mutate<R>(
        &self,
        change: impl FnOnce(&mut Snapshot) -> Result<R, CatalogError>,
    ) -> Result<(Arc<Snapshot>, R), CatalogError> {
        let mut guard = self.inner.write().await;
        let before = guard.clone();
        if let Some(reason) = &before.broken {
            return Err(CatalogError::Unavailable(format!(
                "the model catalog cannot be changed while it cannot be read: {reason}"
            )));
        }
        let mut draft = (*before).clone();
        let outcome = change(&mut draft)?;
        let committed = self.commit(&before, draft).await?;
        *guard = committed.clone();
        Ok((committed, outcome))
    }

    async fn commit(
        &self,
        before: &Snapshot,
        after: Snapshot,
    ) -> Result<Arc<Snapshot>, CatalogError> {
        let now = now_ms();
        let content_changed = before.sources != after.sources
            || before.models != after.models
            || before.machines != after.machines;
        let mut after = after;
        if content_changed {
            after.revision = before.revision + 1;
            after.updated_at = now;
        }

        // Sources: new and changed records, changed keys, removed rows.
        let mut upserts = Vec::new();
        let mut keys = Vec::new();
        for entry in &after.sources {
            match before
                .sources
                .iter()
                .find(|old| old.source.id == entry.source.id)
            {
                None => upserts.push(CatalogSourceRow {
                    source: entry.source.clone(),
                    api_key_enc: entry.sealed_key.as_ref().map(|key| key.to_vec()),
                    created_at: entry.created_at,
                    updated_at: now,
                }),
                Some(old) if old != entry => {
                    if old.source != entry.source {
                        upserts.push(CatalogSourceRow {
                            source: entry.source.clone(),
                            api_key_enc: entry.sealed_key.as_ref().map(|key| key.to_vec()),
                            created_at: entry.created_at,
                            updated_at: now,
                        });
                    } else if old.sealed_key != entry.sealed_key {
                        keys.push((
                            entry.source.id.clone(),
                            entry.sealed_key.as_ref().map(|key| key.to_vec()),
                        ));
                    }
                }
                _ => {}
            }
        }
        if !upserts.is_empty() {
            self.store.upsert_catalog_sources(&upserts).await?;
        }
        for (id, key) in keys {
            self.store
                .set_catalog_source_key(&id, key.as_deref())
                .await?;
        }
        for old in &before.sources {
            if !after
                .sources
                .iter()
                .any(|entry| entry.source.id == old.source.id)
            {
                self.store.delete_catalog_source(&old.source.id).await?;
            }
        }

        // Models.
        let changed_models: Vec<CatalogModelRow> = after
            .models
            .iter()
            .filter(|model| {
                before
                    .models
                    .iter()
                    .find(|old| old.id == model.id)
                    .is_none_or(|old| old != *model)
            })
            .map(|model| CatalogModelRow {
                model: model.clone(),
                created_at: 0,
                updated_at: now,
            })
            .collect();
        if !changed_models.is_empty() {
            self.store.upsert_catalog_models(&changed_models).await?;
        }
        for old in &before.models {
            if !after.models.iter().any(|model| model.id == old.id) {
                self.store.delete_catalog_model(&old.id).await?;
            }
        }

        // Machines.
        for machine in &after.machines {
            let changed = before
                .machines
                .iter()
                .find(|old| old.machine_id == machine.machine_id)
                .is_none_or(|old| old.record != machine.record);
            if changed {
                self.store
                    .upsert_catalog_machine(&machine.machine_id, &machine.record)
                    .await?;
            }
        }
        for old in &before.machines {
            if !after
                .machines
                .iter()
                .any(|machine| machine.machine_id == old.machine_id)
            {
                self.store.delete_catalog_machine(&old.machine_id).await?;
            }
        }

        if content_changed
            || before.disabled != after.disabled
            || before.forgotten != after.forgotten
        {
            // Past whatever another writer (the importer) left stored: the
            // revision never goes back, and the stamp is the newest, so that
            // a later write of its own is seen by the reload.
            let stored = self.store.catalog_state().await?;
            if content_changed {
                after.revision = before
                    .revision
                    .max(stored.as_ref().map_or(0, |state| state.revision))
                    + 1;
            }
            after.updated_at = self.store.next_catalog_stamp().await?;
            self.store
                .save_catalog_state(&CatalogState {
                    revision: after.revision,
                    updated_at: after.updated_at,
                    disabled: after.disabled,
                    forgotten: after.forgotten.clone(),
                })
                .await?;
        }
        Ok(Arc::new(after))
    }

    // -----------------------------------------------------------------------
    // Settings page
    // -----------------------------------------------------------------------

    /// `GET /api/v1/model-catalog`: the catalog, and one row per machine —
    /// every machine the hub knows, read or not, and one it no longer lists
    /// while its record stays.
    pub async fn status(&self, machines: &[MachineRow]) -> ModelCatalogStatusResponse {
        let snap = self.snapshot().await;
        let catalog = (!snap.disabled && snap.broken.is_none()).then(|| ModelCatalogView {
            revision: snap.revision,
            updated_at: snap.updated_at,
            sources: snap
                .sources
                .iter()
                .map(|entry| entry.source.clone())
                .collect(),
            models: snap.models.clone(),
        });
        let reachability = self.reachability.lock().await;

        let mut listed: Vec<(String, Option<&MachineRow>, Option<&CatalogMachineRow>)> = Vec::new();
        for row in machines {
            let record = snap
                .machines
                .iter()
                .find(|machine| machine.machine_id == row.id);
            listed.push((row.id.clone(), Some(row), record));
        }
        for record in &snap.machines {
            if !machines.iter().any(|row| row.id == record.machine_id) {
                listed.push((record.machine_id.clone(), None, Some(record)));
            }
        }

        let mut views = Vec::new();
        for (machine_id, row, record) in listed {
            let online = row.is_some_and(|row| row.online_state == "online");
            if !online && snap.forgotten.contains(&machine_id) {
                continue;
            }
            let capable = row.is_some_and(|row| runner_reads_its_setup(row.capabilities.as_ref()));
            // The hub no longer lists it: it is gone, not "a runner that
            // needs an upgrade"; its name is the one last read.
            let gone = row.is_none();
            let claude = record
                .and_then(|record| record.record.claude.clone())
                .unwrap_or_default();
            let dsh = record
                .and_then(|record| record.record.dsh.clone())
                .unwrap_or_default();
            let agent_view = |stored: &str, note: Option<String>| {
                let stored = (!stored.trim().is_empty()).then_some(stored);
                let status = match (gone, capable, stored) {
                    (true, _, stored) => stored.unwrap_or("not-collected"),
                    (false, false, _) => "old-runner",
                    (false, true, stored) => stored.unwrap_or("not-collected"),
                };
                MachineAgentView {
                    status: status.to_string(),
                    note,
                }
            };
            let mut holds_dsh: Vec<String> = Vec::new();
            if let Some(own) = &dsh.own_source_id {
                holds_dsh.push(own.clone());
            }
            for route in &dsh.own_routes {
                if let Some(source) = &route.source_id
                    && !holds_dsh.contains(source)
                {
                    holds_dsh.push(source.clone());
                }
            }
            let mut groups = Vec::new();
            if let Some(own) = &claude.own_source_id {
                groups.push(ModelCatalogGroupView {
                    source_id: Some(own.clone()),
                    name: snap
                        .source_of(own, "claude")
                        .map(|entry| entry.source.name.clone())
                        .unwrap_or_else(|| own.clone()),
                    agents: vec!["claude".into()],
                    dsh: None,
                    models: snap
                        .models
                        .iter()
                        .filter(|model| {
                            model.source_id == *own && model.agents.iter().any(|a| a == "claude")
                        })
                        .count(),
                });
            }
            if let Some(own) = &dsh.own_source_id {
                groups.push(ModelCatalogGroupView {
                    source_id: Some(own.clone()),
                    name: snap
                        .source_of(own, "dsh")
                        .map(|entry| entry.source.name.clone())
                        .unwrap_or_else(|| own.clone()),
                    agents: vec!["dsh".into()],
                    dsh: Some(serde_json::json!({"fixed": true})),
                    models: snap
                        .models
                        .iter()
                        .filter(|model| {
                            model.source_id == *own && model.agents.iter().any(|a| a == "dsh")
                        })
                        .count(),
                });
            }
            for route in &dsh.own_routes {
                groups.push(ModelCatalogGroupView {
                    source_id: route.source_id.clone(),
                    name: if route.display_name.trim().is_empty() {
                        route.route_id.clone()
                    } else {
                        route.display_name.clone()
                    },
                    agents: vec!["dsh".into()],
                    dsh: Some(serde_json::json!({"routes": [route.route_id]})),
                    models: route
                        .source_id
                        .as_ref()
                        .map_or(route.models.len(), |source| {
                            snap.models
                                .iter()
                                .filter(|model| {
                                    model.source_id == *source
                                        && model.agents.iter().any(|a| a == "dsh")
                                })
                                .count()
                        }),
                });
            }
            // What the last probe said, of the gateways there are now.
            let reachability = reachability
                .by_machine
                .get(&machine_id)
                .map(|probes| {
                    snap.sources
                        .iter()
                        .filter_map(|entry| {
                            probes
                                .get(&entry.source.id)
                                .cloned()
                                .map(|probe| (entry.source.id.clone(), probe))
                        })
                        .collect::<BTreeMap<String, ReachabilityView>>()
                })
                .unwrap_or_default();
            views.push(ModelCatalogMachineStatus {
                machine_id: machine_id.clone(),
                // The hub's name for the machine as it is now; the last one
                // it had once it is gone; else the one it was read under.
                name: row
                    .and_then(|row| row.name.clone())
                    .filter(|name| !name.trim().is_empty())
                    .or_else(|| record.map(|record| record.record.name.clone()))
                    .unwrap_or_else(|| machine_id.clone()),
                online,
                capable,
                collected_at: record.map(|record| record.record.collected_at),
                last_read_error: record.and_then(|record| record.record.last_read_error.clone()),
                gone: gone.then_some(true),
                relay_connected: online,
                claude: agent_view(&claude.status, claude.note.clone()),
                dsh: agent_view(&dsh.status, dsh.note.clone()),
                reachability,
                holds: berry_protocol::MachineHolds {
                    claude: claude.own_source_id.clone(),
                    dsh: holds_dsh,
                },
                groups: Some(groups),
            });
        }
        ModelCatalogStatusResponse {
            disabled: Some(snap.disabled),
            broken: snap.broken.clone(),
            unreadable: false,
            catalog,
            machines: views,
        }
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
                let readdressed = match &req.base_url {
                    Some(base_url) => {
                        let base_url = canonical_gateway_url(base_url)?;
                        let normalized = normalize_gateway_url(&base_url);
                        if let Some(other) = snap.sources.iter().find(|other| {
                            other.source.id != id
                                && normalize_gateway_url(&other.source.base_url) == normalized
                        }) {
                            return Err(CatalogError::conflict(
                                "gateway-exists",
                                format!("Another gateway already has the address {normalized}"),
                            )
                            .with_details(json!({"sourceId": other.source.id})));
                        }
                        Some(base_url)
                    }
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
                Ok(entry.source.clone())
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
            snap.models.retain(|model| model.source_id != id);
            Ok(())
        })
        .await?;
        Ok(())
    }

    /// `POST /api/v1/model-catalog/models`.
    pub async fn add_model(
        &self,
        source_id: &str,
        model: &str,
        name: Option<&str>,
        claude_model: Option<&str>,
    ) -> Result<ModelCatalogModel, CatalogError> {
        let model = model.trim();
        if model.is_empty() || model.chars().count() > 256 {
            return Err(CatalogError::BadRequest(
                "model must be 1-256 characters".into(),
            ));
        }
        let (_, added) = self
            .mutate(|snap| {
                let source = snap
                    .sources
                    .iter()
                    .find(|entry| entry.source.id == source_id)
                    .ok_or_else(|| CatalogError::NotFound(format!("no gateway {source_id}")))?;
                let agents: Vec<String> = ["claude", "dsh"]
                    .iter()
                    .filter(|agent| source.source.serves(agent))
                    .map(|agent| (*agent).to_string())
                    .collect();
                if agents.is_empty() {
                    return Err(CatalogError::conflict(
                        "gateway-unread",
                        "No machine holds a key for this gateway".to_string(),
                    ));
                }
                let name = name
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_string);
                let claude_model = claude_model
                    .map(str::trim)
                    .filter(|claude_model| !claude_model.is_empty())
                    .map(str::to_string);
                // Added by hand: the owner wants this one in the pickers,
                // also when it was there before and they had unticked it.
                if let Some(row) = snap
                    .models
                    .iter_mut()
                    .find(|row| row.source_id == source_id && row.model == model)
                {
                    for agent in &agents {
                        if !row.agents.contains(agent) {
                            row.agents.push(agent.clone());
                        }
                    }
                    row.shown_in_picker = true;
                    row.tick_chosen = Some(true);
                    if name.is_some() {
                        row.name = name.clone();
                    }
                    if claude_model.is_some() {
                        row.claude_model = claude_model.clone();
                    }
                    return Ok(row.clone());
                }
                let id = fresh_id("m_", |candidate| snap.model(candidate).is_some());
                let added = ModelCatalogModel {
                    id,
                    source_id: source_id.to_string(),
                    model: model.to_string(),
                    name,
                    claude_model,
                    agents,
                    shown_in_picker: true,
                    tick_chosen: Some(true),
                    origin: Some("manual".into()),
                    ..Default::default()
                };
                snap.models.push(added.clone());
                Ok(added)
            })
            .await?;
        Ok(added)
    }

    /// `PATCH /api/v1/model-catalog/models/{id}`.
    pub async fn update_model(
        &self,
        id: &str,
        req: UpdateModelCatalogModelRequest,
    ) -> Result<ModelCatalogModel, CatalogError> {
        let (_, model) = self
            .mutate(|snap| {
                let index = snap
                    .models
                    .iter()
                    .position(|model| model.id == id)
                    .ok_or_else(|| CatalogError::NotFound(format!("no model {id}")))?;
                let model = &mut snap.models[index];
                if let Some(name) = &req.name {
                    model.name = name
                        .as_deref()
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map(str::to_string);
                }
                if let Some(claude_model) = &req.claude_model {
                    model.claude_model = claude_model
                        .as_deref()
                        .map(str::trim)
                        .filter(|claude_model| !claude_model.is_empty())
                        .map(str::to_string);
                }
                if let Some(shown) = req.shown_in_picker {
                    model.shown_in_picker = shown;
                    model.tick_chosen = Some(true);
                }
                Ok(model.clone())
            })
            .await?;
        Ok(model)
    }

    /// `POST /api/v1/model-catalog/models/shown`: tick or untick many.
    pub async fn set_models_shown(
        &self,
        ids: &[String],
        shown: bool,
    ) -> Result<usize, CatalogError> {
        let (_, changed) = self
            .mutate(|snap| {
                let mut changed = 0;
                for model in snap.models.iter_mut() {
                    if ids.iter().any(|id| id == &model.id) {
                        model.shown_in_picker = shown;
                        model.tick_chosen = Some(true);
                        changed += 1;
                    }
                }
                Ok(changed)
            })
            .await?;
        Ok(changed)
    }

    /// `DELETE /api/v1/model-catalog/models/{id}`. One a machine still uses
    /// would come back at that machine's next read: refused, naming them.
    pub async fn delete_model(&self, id: &str) -> Result<(), CatalogError> {
        self.mutate(|snap| {
            let row = snap
                .models
                .iter()
                .find(|model| model.id == id)
                .ok_or_else(|| CatalogError::NotFound(format!("no model {id}")))?;
            if row.origin.as_deref() == Some("machine") {
                let users = machines_using_model(snap, row);
                if !users.is_empty() {
                    return Err(CatalogError::conflict(
                        "model-in-use",
                        format!(
                            "This model is still used on {} and would come back at their next read: untick it instead",
                            users.join(", ")
                        ),
                    )
                    .with_details(json!({"machines": users})));
                }
            }
            snap.models.retain(|model| model.id != id);
            Ok(())
        })
        .await?;
        Ok(())
    }

    /// Forget a machine: its record and its probes go, and while it is away
    /// it is not listed; it is listed anew — and read — when it is back.
    pub async fn delete_machine(&self, machine_id: &str) -> Result<(), CatalogError> {
        self.mutate(|snap| {
            snap.machines
                .retain(|machine| machine.machine_id != machine_id);
            if !snap.forgotten.iter().any(|id| id == machine_id) {
                snap.forgotten.push(machine_id.to_string());
            }
            Ok(())
        })
        .await?;
        let mut reachability = self.reachability.lock().await;
        reachability.by_machine.remove(machine_id);
        reachability.offline_since.remove(machine_id);
        Ok(())
    }

    /// Switch the catalog off: empty it and revoke every relay token.
    pub async fn disable(&self) -> Result<(), CatalogError> {
        let mut guard = self.inner.write().await;
        // Past whatever another writer (the importer) left stored.
        let stored = self.store.catalog_state().await?;
        let stamp = self.store.next_catalog_stamp().await?;
        let mut state = CatalogState {
            revision: guard
                .revision
                .max(stored.as_ref().map_or(0, |state| state.revision))
                + 1,
            updated_at: stamp,
            disabled: true,
            forgotten: Vec::new(),
        };
        self.store.clear_catalog(&state).await?;
        state.disabled = true;
        self.store.revoke_all_relay_tokens(now_ms()).await?;
        self.minted.lock().await.clear();
        *self.reachability.lock().await = Reachability::default();
        *guard = Arc::new(Snapshot {
            revision: state.revision,
            updated_at: state.updated_at,
            disabled: true,
            broken: None,
            forgotten: Vec::new(),
            sources: Vec::new(),
            models: Vec::new(),
            machines: Vec::new(),
        });
        Ok(())
    }

    /// `GET /api/v1/model-catalog/calls`.
    pub async fn calls(
        &self,
        machine: Option<&str>,
    ) -> Result<ModelCallAuditResponse, CatalogError> {
        let calls = self.store.recent_model_calls(CALLS_PAGE, machine).await?;
        Ok(ModelCallAuditResponse {
            retained_days: RELAY_AUDIT_DAYS,
            calls,
        })
    }

    /// Delete audit rows and tokens past their retention.
    pub async fn prune(&self, now: i64) -> Result<(u64, u64), CatalogError> {
        let calls = self
            .store
            .prune_model_calls(now - i64::from(RELAY_AUDIT_DAYS) * 86_400_000)
            .await?;
        let tokens = self
            .store
            .prune_relay_tokens(now - RELAY_TOKEN_IDLE_MS)
            .await?;
        Ok((calls, tokens))
    }

    // -----------------------------------------------------------------------
    // Reading a machine
    // -----------------------------------------------------------------------

    /// The environment variables to read on `machine`: the ones its own dsh
    /// routes name, as far as the catalog does not hold a key for yet.
    pub async fn key_env_names_for(&self, machine_id: &str) -> Vec<String> {
        let snap = self.snapshot().await;
        let mut names = Vec::new();
        for machine in &snap.machines {
            let Some(dsh) = machine.record.dsh.as_ref() else {
                continue;
            };
            // Every machine's routes: a key named the same way on this machine
            // opens the gateway it was filed under for everyone.
            for route in &dsh.own_routes {
                if let Some(config) = &route.config
                    && let Some(name) = config.get("apiKeyEnv").and_then(serde_json::Value::as_str)
                    && config.get("apiKey").is_none()
                    && !names.iter().any(|known| known == name)
                {
                    names.push(name.to_string());
                }
            }
            if machine.machine_id == machine_id
                && let Some(config) = &dsh.own_llm_config
                && let Some(name) = config.get("apiKeyEnv").and_then(serde_json::Value::as_str)
                && !names.iter().any(|known| known == name)
            {
                names.push(name.to_string());
            }
        }
        names
    }

    /// Fold a machine's answer to `hub.collect` into the catalog.
    pub async fn merge_collected(
        &self,
        machine_id: &str,
        machine_name: Option<&str>,
        answer: &CollectModelSetupResponse,
    ) -> Result<(Vec<String>, Option<String>), CatalogError> {
        // A failure to read is recorded on the machine's record, not lost.
        let now = now_ms();
        let cipher = self.cipher.clone();
        let (_, (gained, error)) = self
            .mutate(|snap| {
                let mut gained: Vec<String> = Vec::new();
                let name_from_machine = machine_name.unwrap_or(machine_id).to_string();
                let mut record = snap
                    .machines
                    .iter()
                    .find(|machine| machine.machine_id == machine_id)
                    .map(|machine| machine.record.clone())
                    .unwrap_or_else(|| ModelCatalogMachine {
                        name: name_from_machine.clone(),
                        collected_at: now,
                        ..Default::default()
                    });
                if machine_name.is_some_and(|name| !name.trim().is_empty())
                    && record.name.trim().is_empty()
                {
                    record.name = name_from_machine;
                }
                record.collected_at = now;
                // Read while it is back: it is listed again.
                snap.forgotten.retain(|id| id != machine_id);
                record.read_with = Some(3);
                record.last_read_error = None;

                // Claude Code: the gateway the machine's own settings point at.
                if let Some(claude_setup) = &answer.claude {
                    merge_claude(
                        snap,
                        &mut record,
                        machine_id,
                        claude_setup,
                        &cipher,
                        &mut gained,
                    );
                }

                // dsh: every route (any machine's) whose key variable this
                // machine holds a value for.
                let mut routes_by_env: BTreeMap<String, Vec<String>> = BTreeMap::new();
                for machine in &snap.machines {
                    let Some(dsh) = machine.record.dsh.as_ref() else {
                        continue;
                    };
                    for route in &dsh.own_routes {
                        let (Some(source_id), Some(config)) = (&route.source_id, &route.config)
                        else {
                            continue;
                        };
                        if let Some(env) =
                            config.get("apiKeyEnv").and_then(serde_json::Value::as_str)
                        {
                            routes_by_env
                                .entry(env.to_string())
                                .or_default()
                                .push(source_id.clone());
                        }
                    }
                    if let (Some(own), Some(config)) = (&dsh.own_source_id, &dsh.own_llm_config)
                        && let Some(env) =
                            config.get("apiKeyEnv").and_then(serde_json::Value::as_str)
                    {
                        routes_by_env
                            .entry(env.to_string())
                            .or_default()
                            .push(own.clone());
                    }
                }
                for (env, value) in &answer.key_refs {
                    let Some(source_ids) = routes_by_env.get(env) else {
                        continue;
                    };
                    for source_id in source_ids {
                        if set_key(snap, source_id, value, &cipher) {
                            gained.push(source_id.clone());
                        }
                    }
                }

                match snap
                    .machines
                    .iter_mut()
                    .find(|machine| machine.machine_id == machine_id)
                {
                    Some(existing) => {
                        existing.record = record;
                        existing.updated_at = now;
                    }
                    None => snap.machines.push(CatalogMachineRow {
                        machine_id: machine_id.to_string(),
                        record,
                        updated_at: now,
                    }),
                }
                let error: Option<String> = None;
                Ok((gained, error))
            })
            .await?;
        Ok((gained, error))
    }

    /// Note that a machine could not be read.
    pub async fn record_read_error(
        &self,
        machine_id: &str,
        code: &str,
    ) -> Result<(), CatalogError> {
        self.mutate(|snap| {
            let now = now_ms();
            match snap
                .machines
                .iter_mut()
                .find(|machine| machine.machine_id == machine_id)
            {
                Some(machine) => {
                    machine.record.last_read_error = Some(MachineReadError {
                        at: now,
                        code: code.to_string(),
                    })
                }
                None => snap.machines.push(CatalogMachineRow {
                    machine_id: machine_id.to_string(),
                    record: ModelCatalogMachine {
                        name: machine_id.to_string(),
                        collected_at: 0,
                        last_read_error: Some(MachineReadError {
                            at: now,
                            code: code.to_string(),
                        }),
                        ..Default::default()
                    },
                    updated_at: now,
                }),
            }
            Ok(())
        })
        .await?;
        Ok(())
    }

    /// Ask the gateways for their model lists with the hub's own keys
    /// (discovery used to need a machine that holds the key).
    /// `POST /api/v1/model-catalog/sources/{id}/discover`: ask the gateways
    /// the hub holds a key for what models they have, and add the ones the
    /// catalog does not. `(added, not reached)`.
    pub async fn discover(&self, source_ids: &[String]) -> Result<(usize, usize), CatalogError> {
        let snap = self.snapshot().await;
        let probes = self.probe_sources(&snap, source_ids).await;
        let mut added = 0;
        let mut unreachable = 0;
        for (source_id, agents, result) in &probes {
            match result.listed_model_ids.as_ref() {
                Some(listed) if result.state == "reachable" => {
                    added += self.absorb_listing(source_id, agents, listed).await?;
                }
                Some(_) => {}
                None => unreachable += 1,
            }
        }
        Ok((added, unreachable))
    }

    /// Probe the gateways `source_ids` with the keys the hub holds, as the
    /// agent each is asked for (Claude Code's side when it has one, else
    /// dsh's). A gateway the hub holds no key for comes to nothing.
    async fn probe_sources(
        &self,
        snap: &Snapshot,
        source_ids: &[String],
    ) -> Vec<(String, Vec<String>, ProbeResult)> {
        let targets: Vec<(String, Vec<String>, ProbeSource, Vec<u8>)> = source_ids
            .iter()
            .filter_map(|source_id| {
                let entry = snap
                    .source_of(source_id, "claude")
                    .or_else(|| snap.source_of(source_id, "dsh"))?;
                let key = self.open_key(snap, &entry.source.id)?;
                let agent = if entry.source.claude.is_some() {
                    "claude"
                } else {
                    "dsh"
                };
                Some((
                    entry.source.id.clone(),
                    agents_of(entry),
                    probe_of(snap, entry, agent, None),
                    key,
                ))
            })
            .collect();
        futures_util::stream::iter(targets)
            .map(|(id, agents, probe, key)| async move {
                let result = self
                    .prober
                    .probe(
                        &probe.base_url,
                        Some(&String::from_utf8_lossy(&key)),
                        probe.probe_model.as_deref(),
                        probe.protocol.as_deref().unwrap_or(DSH_DEFAULT_PROTOCOL),
                    )
                    .await;
                (id, agents, result)
            })
            .buffer_unordered(PROBE_CONCURRENCY)
            .collect()
            .await
    }

    /// The models a reachable gateway listed join the catalog, one row per
    /// model it does not have, for the agents the gateway serves.
    async fn absorb_listing(
        &self,
        source_id: &str,
        agents: &[String],
        listed: &[String],
    ) -> Result<usize, CatalogError> {
        let (_, added) = self
            .mutate(|snap| {
                let mut added = 0;
                for model_id in listed {
                    if snap
                        .models
                        .iter()
                        .any(|model| model.source_id == *source_id && model.model == *model_id)
                    {
                        continue;
                    }
                    let id = fresh_id("m_", |candidate| snap.model(candidate).is_some());
                    snap.models.push(ModelCatalogModel {
                        id,
                        source_id: source_id.to_string(),
                        model: model_id.clone(),
                        agents: agents.to_vec(),
                        shown_in_picker: false,
                        origin: Some("discovered".into()),
                        ..Default::default()
                    });
                    added += 1;
                }
                Ok(added)
            })
            .await?;
        Ok(added)
    }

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
    /// for the settings page, and the models a reachable gateway listed join
    /// the catalog. Whether the probes are due is the caller's to say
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
                (
                    entry.source.id.clone(),
                    ReachabilityView {
                        claude: berry_probe::skipped("no-key"),
                        dsh: berry_probe::skipped("no-key"),
                        checked_at: Some(checked_at),
                    },
                )
            })
            .collect();
        // What the hub asks itself, and what the machine is asked
        // (`true` is dsh's side of a gateway, `false` Claude Code's).
        let mut hub_side: Vec<(usize, bool)> = Vec::new();
        let mut own_side: Vec<(usize, bool)> = Vec::new();
        for (index, entry) in snap.sources.iter().enumerate() {
            for agent in RELAY_AGENTS {
                if !entry.source.serves(agent) {
                    continue;
                }
                let is_dsh = *agent == "dsh";
                let view = views
                    .get_mut(&entry.source.id)
                    .expect("every source has a view");
                let slot = if is_dsh {
                    &mut view.dsh
                } else {
                    &mut view.claude
                };
                match snap.reach_to(machine_id, &entry.source.id, agent) {
                    Ok(plan::Reach::Relay) => hub_side.push((index, is_dsh)),
                    Ok(plan::Reach::Direct) => {
                        own_side.push((index, is_dsh));
                        *slot = berry_probe::skipped("machine-offline");
                    }
                    Err(reason) => *slot = berry_probe::skipped(reason),
                }
            }
        }

        // The hub's own probes.
        let targets: Vec<(usize, bool, ProbeSource, Vec<u8>)> = hub_side
            .iter()
            .filter_map(|(index, is_dsh)| {
                let entry = &snap.sources[*index];
                Some((
                    *index,
                    *is_dsh,
                    probe_of(&snap, entry, agent_of(*is_dsh), None),
                    self.open_key(&snap, &entry.source.id)?,
                ))
            })
            .collect();
        let results: Vec<(usize, bool, ProbeResult)> = futures_util::stream::iter(targets)
            .map(|(index, is_dsh, probe, key)| async move {
                let result = self
                    .prober
                    .probe(
                        &probe.base_url,
                        Some(&String::from_utf8_lossy(&key)),
                        probe.probe_model.as_deref(),
                        probe.protocol.as_deref().unwrap_or(DSH_DEFAULT_PROTOCOL),
                    )
                    .await;
                (index, is_dsh, result)
            })
            .buffer_unordered(PROBE_CONCURRENCY)
            .collect()
            .await;
        for (index, is_dsh, result) in results {
            let entry = &snap.sources[index];
            let view = views
                .get_mut(&entry.source.id)
                .expect("every source has a view");
            if is_dsh {
                view.dsh = result;
            } else {
                view.claude = result;
            }
        }

        // The machine's own probes, for the gateways only it holds a key for.
        if capable && !own_side.is_empty() {
            let record = snap.machine(machine_id);
            let sources: Vec<ProbeSource> = own_side
                .iter()
                .map(|(index, is_dsh)| {
                    probe_of(&snap, &snap.sources[*index], agent_of(*is_dsh), record)
                })
                .collect();
            match ask_runner(ProbeModelSourcesRequest { sources }).await {
                Ok(response) => {
                    for result in response.results {
                        for (index, is_dsh) in &own_side {
                            let entry = &snap.sources[*index];
                            if entry.source.id != result.id {
                                continue;
                            }
                            let view = views
                                .get_mut(&entry.source.id)
                                .expect("every source has a view");
                            if *is_dsh {
                                view.dsh = result.dsh.clone();
                            } else {
                                view.claude = result.claude.clone();
                            }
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

        // What a reachable gateway listed joins the catalog.
        let mut added = 0;
        for entry in &snap.sources {
            let Some(view) = views.get(&entry.source.id) else {
                continue;
            };
            let agents = agents_of(entry);
            for (agent, result) in [("claude", &view.claude), ("dsh", &view.dsh)] {
                if !agents.iter().any(|a| a == agent) {
                    continue;
                }
                if result.state == "reachable"
                    && let Some(listed) = &result.listed_model_ids
                {
                    added += self
                        .absorb_listing(&entry.source.id, &agents, listed)
                        .await?;
                    break;
                }
            }
        }

        let mut reachability = self.reachability.lock().await;
        reachability
            .by_machine
            .insert(machine_id.to_string(), views);
        reachability.offline_since.remove(machine_id);
        Ok((added, 0))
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
                fixed.base_url = format!("{}/dsh/fixed", grant.url_base);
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
                expires_at: now + RELAY_TOKEN_IDLE_MS,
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
            expires_at: now + RELAY_TOKEN_IDLE_MS,
        })
    }

    /// Resolve a relay token: the session it belongs to and what it may
    /// reach, or `None` when it is unknown, revoked or idle-expired.
    pub async fn relay_token(&self, token: &str) -> Option<RelayTokenRow> {
        let hash = sha256_hex(token.trim().as_bytes());
        let row = self.store.relay_token_by_hash(&hash).await.ok()??;
        let now = now_ms();
        if row.revoked_at.is_some() || now - row.last_used_at > RELAY_TOKEN_IDLE_MS {
            return None;
        }
        if now - row.last_used_at > TOUCH_EVERY_MS {
            let _ = self.store.touch_relay_token(&row.token_hash, now).await;
        }
        Some(row)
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
fn machines_holding(snap: &Snapshot, source_id: &str) -> Vec<String> {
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
fn claude_models_in_use(seats: &BTreeMap<String, String>) -> Vec<String> {
    CLAUDE_LAUNCH_ENV_KEYS
        .iter()
        .filter_map(|key| seats.get(*key))
        .map(|value| strip_claude_1m_suffix(value).to_string())
        .collect()
}

/// The machines that still use a model, as their records say.
fn machines_using_model(snap: &Snapshot, row: &ModelCatalogModel) -> Vec<String> {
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

fn fresh_id(prefix: &str, taken: impl Fn(&str) -> bool) -> String {
    loop {
        let id = random_id(prefix);
        if !taken(&id) {
            return id;
        }
    }
}

/// Seal and store a key on a gateway, unless it is empty. `true` when the
/// gateway gained a key (had none before).
fn set_key(snap: &mut Snapshot, source_id: &str, value: &str, cipher: &KeyCipher) -> bool {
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
fn merge_claude(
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
                discovered_at: Some(now_ms()),
                has_key: false,
                extra: BTreeMap::new(),
            },
            sealed_key: None,
            created_at: now_ms(),
        });
        entry_index = Some(snap.sources.len() - 1);
    }
    let index = entry_index.unwrap_or_default();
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

const CLAUDE_ALIASES: &[&str] = &[
    "default", "auto", "opus", "sonnet", "haiku", "fable", "opusplan",
];

fn host_name_of(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_string))
        .unwrap_or_else(|| url.chars().take(64).collect())
}

/// An agent's side of a gateway.
fn agent_of(is_dsh: bool) -> &'static str {
    if is_dsh { "dsh" } else { "claude" }
}

/// The agents a gateway is spoken to for.
fn agents_of(entry: &SourceEntry) -> Vec<String> {
    RELAY_AGENTS
        .iter()
        .filter(|agent| entry.source.serves(agent))
        .map(|agent| (*agent).to_string())
        .collect()
}

/// How a gateway is probed for an agent: its address, the protocol that
/// agent speaks (dsh's for dsh, the Anthropic one for Claude Code), and a
/// model of the gateway for the one-token request, with the variable the
/// machine's own dsh route reads the key from when the record says so.
fn probe_of(
    snap: &Snapshot,
    entry: &SourceEntry,
    agent: &str,
    record: Option<&ModelCatalogMachine>,
) -> ProbeSource {
    let protocol = (agent == "dsh").then(|| entry.source.dsh_protocol());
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
fn dsh_key_env_of(record: Option<&ModelCatalogMachine>, source_id: &str) -> Option<String> {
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
