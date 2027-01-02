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

mod budget;
mod claude_plan;
pub mod codex_plan;
mod picker;
pub mod plan;
mod probe_sessions;
mod sources;

pub use probe_sessions::runner_reads_its_setup;
use probe_sessions::{
    fresh_id, machines_holding, machines_using_model, merge_claude, merge_collected_gateway,
    set_key,
};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use berry_probe::Prober;
use berry_protocol::{
    CollectModelSetupResponse, MachineAgentView, MachineReadError, ModelCallAuditResponse,
    ModelCatalogGroupView, ModelCatalogMachine, ModelCatalogMachineStatus, ModelCatalogModel,
    ModelCatalogSource, ModelCatalogStatusResponse, ModelCatalogView, RELAY_AGENTS,
    RELAY_AUDIT_DAYS, RELAY_TOKEN_IDLE_MS, ReachabilityView, UpdateModelCatalogModelRequest,
};
use berry_store::{
    CatalogData, CatalogMachineRow, CatalogModelRow, CatalogSourceRow, CatalogState, MachineRow,
    Store,
};
use rand::RngCore;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, RwLock};

use crate::model_keys::KeyCipher;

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
pub(super) const TOKENS_PER_SESSION: usize = 8;
/// Newest calls the settings page lists.
const CALLS_PAGE: i64 = 500;
/// How long a session's token is left untouched between two calls before its
/// last use is written down again (the relay would otherwise write per call).
pub(super) const TOUCH_EVERY_MS: i64 = 60_000;

/// The newest token of a session, as minted (only the hash is stored).
#[derive(Debug, Clone)]
pub(super) struct MintedToken {
    pub(super) token: String,
    pub(super) gateways: Vec<String>,
    pub(super) machine_id: String,
    pub(super) namespace: String,
}

pub struct ModelCatalog {
    store: Store,
    cipher: Arc<KeyCipher>,
    public_url: Option<String>,
    /// Idle lifetime of a session's relay token (`BERRY_RELAY_TOKEN_IDLE_MS`).
    token_idle_ms: i64,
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
    /// Soft budget alerts already logged, by `budget:day` (in memory).
    pub(super) soft_alerted: Mutex<HashSet<String>>,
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
pub(super) const PROBE_CONCURRENCY: usize = 4;

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(super) fn random_id(prefix: &str) -> String {
    let mut bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    format!("{prefix}{}", hex::encode(bytes))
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
            token_idle_ms: RELAY_TOKEN_IDLE_MS,
            inner: RwLock::new(Arc::new(Snapshot::default())),
            minted: Mutex::new(HashMap::new()),
            reachability: Mutex::new(Reachability::default()),
            soft_alerted: Mutex::new(HashSet::new()),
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

    /// Re-seal every stored gateway key under the active key in the
    /// `v1 || kid` format (`POST /api/v1/model-catalog/keys/rotate`, W1-04).
    /// Every key is opened first; if any fails nothing is written. Records
    /// already under the active kid are left untouched (the call is
    /// idempotent), and the batch write is one transaction.
    pub async fn rotate_key_encryption(&self) -> Result<serde_json::Value, CatalogError> {
        if !self.cipher.is_configured() {
            return Err(CatalogError::Unavailable(
                "no BERRY_SECRET_KEY configured; gateway keys cannot be re-sealed".into(),
            ));
        }
        let data = self.store.load_catalog().await?;
        let total = data.sources.len();
        let with_key = data
            .sources
            .iter()
            .filter(|row| row.api_key_enc.is_some())
            .count();
        // Open every record first (active + previous keys): one unreadable
        // record aborts the whole rotation before any write happens.
        let mut opened: Vec<(&str, &[u8], Vec<u8>)> = Vec::with_capacity(with_key);
        for row in &data.sources {
            let Some(old) = row.api_key_enc.as_deref() else {
                continue;
            };
            let plain = self.cipher.open(old).map_err(|err| {
                CatalogError::Unavailable(format!(
                    "gateway {} key cannot be opened: {err}",
                    row.source.id
                ))
            })?;
            opened.push((row.source.id.as_str(), old, plain));
        }
        let mut updates: Vec<(String, Vec<u8>)> = Vec::new();
        for (id, old, plain) in &opened {
            if !self.cipher.needs_rotation(old) {
                continue;
            }
            let sealed = self.cipher.seal_v1(plain.as_slice()).map_err(|err| {
                CatalogError::Unavailable(format!("gateway {} key cannot be re-sealed: {err}", id))
            })?;
            updates.push(((*id).to_string(), sealed));
        }
        self.store.set_catalog_source_keys(&updates).await?;
        if !updates.is_empty() {
            let mut guard = self.inner.write().await;
            let mut snapshot = (**guard).clone();
            for (id, sealed) in &updates {
                if let Some(entry) = snapshot
                    .sources
                    .iter_mut()
                    .find(|entry| entry.source.id == *id)
                {
                    entry.sealed_key = Some(Arc::new(sealed.clone()));
                }
            }
            snapshot.updated_at = now_ms();
            *guard = Arc::new(snapshot);
        }
        let rotated = updates.len();
        Ok(serde_json::json!({
            "ok": true,
            "total": total,
            "withKey": with_key,
            "rotated": rotated,
            "unchanged": with_key.saturating_sub(rotated),
            "activeKid": self.cipher.active_kid(),
        }))
    }

    /// Set the relay token idle lifetime (`BERRY_RELAY_TOKEN_IDLE_MS`).
    pub fn with_token_idle_ms(mut self, ms: u64) -> Self {
        self.token_idle_ms = i64::try_from(ms.clamp(60_000, 86_400_000)).unwrap_or(43_200_000);
        self
    }

    /// `<public url>/api/v1/relay`: what a session's agent is pointed at.
    pub fn relay_url_base(&self) -> Option<String> {
        self.public_url
            .as_ref()
            .map(|url| format!("{url}/api/v1/relay"))
    }

    /// The sealed key of a gateway, opened for the moment of a call.
    /// The relay token a runtime's embedded gateway accepts from the hub
    /// (`hub.gateway.configure`), derived from the hub secret. `None` when
    /// no secret is configured (the hub seals no keys then either).
    pub fn gateway_relay_token(&self, runtime_id: &str) -> Option<String> {
        self.cipher
            .derive_token(&format!("gateway-relay:{runtime_id}"))
    }

    /// A loopback URL that is the embedded gateway itself (the default
    /// `127.0.0.1:18790`) — a legacy engine source pointing there is served
    /// by that gateway's own configured routes, never re-dispatched to it.
    pub fn is_embedded_gateway_url(url: &str) -> bool {
        reqwest::Url::parse(url.trim()).ok().is_some_and(|parsed| {
            parsed.port() == Some(18790)
                && parsed
                    .host_str()
                    .is_some_and(|host| matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]"))
        })
    }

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
                    }
                    // Key changes are persisted independently of source
                    // changes: upsert COALESCEs NULL to keep an existing key,
                    // so a cleared key (readdress, re-pin, DELETE /key) must
                    // be written with the explicit key update or it comes
                    // back after a reload.
                    if old.sealed_key != entry.sealed_key {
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
    pub async fn status(
        &self,
        machines: &[MachineRow],
        relays: &HashSet<String>,
    ) -> ModelCatalogStatusResponse {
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
                relay_connected: relays.contains(&machine_id),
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
                let agents: Vec<String> = RELAY_AGENTS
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
            .prune_relay_tokens(now - self.token_idle_ms)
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

                // Every gateway the machine's agent platforms (Codex, dsh,
                // Claude Code, ...) are configured with (2.2-W1-08 / P10).
                for gateway in &answer.gateways {
                    merge_collected_gateway(snap, machine_id, gateway, &cipher, &mut gained);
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
}
