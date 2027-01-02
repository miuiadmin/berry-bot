//! Agent Runtime A/B slot switching (Berry 2.2 P12).
//!
//! A runtime is deployed into two immutable disk slots under
//! `<runtime_root>/slots/slot-a` and `slot-b`, with a `current` symlink and a
//! `slot-state.json` describing which slot/generation is active, which one is
//! being booted as candidate, and whether the candidate has passed its
//! confirmation window.  Each generation gets its own `run/gen-<N>` directory
//! (spool, gateway port file, lock) so an old and a new runtime can co-exist
//! during a drain without stepping on each other's files or ports.
//!
//! The module is deliberately independent from the hub protocol: it only
//! reads/writes the local layout.  The hub side negotiates `candidate` →
//! `hub.cutover` → `hub.drain`, while the runner calls into this module to
//! stage, switch and confirm the local slots.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::state::atomic_write_json;

/// Explicit runtime root override (default: `<BERRY_RUNNER_STATE_DIR>/runtime`
/// or `~/.berry-runner/runtime`).
pub const ROOT_ENV: &str = "BERRY_RUNTIME_ROOT";
/// Explicit A/B switch (`1`/`true` enables, `0`/`false` disables). Also
/// implied by [`ROOT_ENV`] or by running from a slot binary.
pub const AB_ENV: &str = "BERRY_RUNNER_AB";
/// Unix control socket of `berry-shim` (when the OS service supervises the
/// shim instead of a runner binary directly).
pub const SHIM_SOCK_ENV: &str = "BERRY_RUNNER_SHIM_SOCK";
/// Runtime generation record for child processes / `runner.hello`.
pub const SLOT_ENV: &str = "BERRY_RUNNER_SLOT";
pub const GENERATION_ENV: &str = "BERRY_RUNNER_GENERATION";
pub const ROLE_ENV: &str = "BERRY_RUNNER_ROLE";
/// Per-generation runtime directory (spool, gateway port, lock).
pub const RUN_DIR_ENV: &str = "BERRY_RUNNER_RUN_DIR";
/// Health confirmation window (ms). Default 30 s; tests use a shorter value.
pub const CONFIRM_MS_ENV: &str = "BERRY_AB_CONFIRM_MS";
pub const DEFAULT_CONFIRM_MS: u64 = 30_000;
/// Optional fixed path for the gateway's bound address (default
/// `<run_dir>/gateway.port`).
pub const GATEWAY_PORT_FILE_ENV: &str = "BERRY_RUNNER_MODEL_GATEWAY_PORT_FILE";
/// Explicit local gateway URL for agent launches (overrides bind/port file).
pub const GATEWAY_URL_ENV: &str = "BERRY_RUNNER_MODEL_GATEWAY_URL";
/// Slot/generation identity injected into spawned agent subprocesses so a
/// draining turn still invokes the `berry` CLI from its own slot (`P12`).
pub const CHILD_SLOT_ENV: &str = "BERRY_RUNTIME_SLOT";
pub const CHILD_GEN_ENV: &str = "BERRY_RUNTIME_GEN";

pub const DEFAULT_RUNTIME_ROOT_DIR: &str = "runtime";
pub const SLOTS_DIR: &str = "slots";
pub const RUN_DIR: &str = "run";
pub const STATE_FILE: &str = "slot-state.json";
pub const CURRENT_LINK: &str = "current";
pub const MANIFEST_FILE: &str = "manifest.json";
pub const RUNNER_BIN: &str = "berry-runner";
pub const CLI_BIN: &str = "berry";
pub const SHIM_SOCK_FILE: &str = "shim.sock";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Slot {
    A,
    B,
}

impl Slot {
    pub fn as_str(self) -> &'static str {
        match self {
            Slot::A => "a",
            Slot::B => "b",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "a" => Some(Slot::A),
            "b" => Some(Slot::B),
            _ => None,
        }
    }

    pub fn other(self) -> Self {
        match self {
            Slot::A => Slot::B,
            Slot::B => Slot::A,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Active,
    Candidate,
    Draining,
}

impl Role {
    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "candidate" => Role::Candidate,
            "draining" => Role::Draining,
            _ => Role::Active,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Role::Active => "active",
            Role::Candidate => "candidate",
            Role::Draining => "draining",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SlotManifest {
    pub slot: Slot,
    #[serde(default)]
    pub sha256: Option<String>,
    /// The sibling `berry` CLI's SHA-256 for a signed dual-binary package.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_sha256: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub build_label: Option<String>,
    pub installed_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SlotState {
    pub schema_version: u32,
    pub active_slot: Slot,
    pub active_generation: u64,
    #[serde(default)]
    pub candidate_slot: Option<Slot>,
    #[serde(default)]
    pub candidate_generation: Option<u64>,
    /// `idle` | `candidate_booting` | `cutover_confirming` | `draining`
    pub phase: String,
    #[serde(default)]
    pub confirmed: bool,
    #[serde(default)]
    pub candidate_boot_attempts: u32,
    pub last_good_slot: Slot,
    /// Generation active before the pending candidate cutover, for rollback.
    #[serde(default)]
    pub last_good_generation: u64,
    /// Why the last automatic rollback happened (observed by the shim).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_rollback_reason: Option<String>,
    /// The unconfirmed generation an automatic rollback restored the previous
    /// good slot from (`P12` hub coordination): reported in `runner.hello` so
    /// the hub accepts the restored generation as active again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollback_from_generation: Option<u64>,
    pub updated_at_ms: i64,
}

impl SlotState {
    pub fn initial(slot: Slot, generation: u64, now_ms: i64) -> Self {
        Self {
            schema_version: 1,
            active_slot: slot,
            active_generation: generation,
            candidate_slot: None,
            candidate_generation: None,
            phase: "idle".to_string(),
            confirmed: true,
            candidate_boot_attempts: 0,
            last_good_slot: slot,
            last_good_generation: generation,
            last_rollback_reason: None,
            rollback_from_generation: None,
            updated_at_ms: now_ms,
        }
    }
}

fn env_nonempty(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn env_truthy(name: &str) -> Option<bool> {
    env_nonempty(name).map(|raw| {
        matches!(
            raw.to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

/// Runtime root for this process, if one can be resolved.
pub fn runtime_root() -> Option<PathBuf> {
    if let Some(root) = env_nonempty(ROOT_ENV) {
        return Some(PathBuf::from(root));
    }
    if let Some(state_dir) = env_nonempty(crate::state::STATE_DIR_ENV) {
        return Some(PathBuf::from(state_dir).join(DEFAULT_RUNTIME_ROOT_DIR));
    }
    env_nonempty("HOME").map(|home| {
        PathBuf::from(home)
            .join(".berry-runner")
            .join(DEFAULT_RUNTIME_ROOT_DIR)
    })
}

/// Whether A/B slot switching is enabled for this process.
pub fn enabled() -> bool {
    if let Some(explicit) = env_truthy(AB_ENV) {
        return explicit;
    }
    if env_nonempty(ROOT_ENV).is_some() || env_nonempty(SHIM_SOCK_ENV).is_some() {
        return true;
    }
    // Running a binary from a slot path implies A/B even if the env was lost.
    if let Some(root) = runtime_root()
        && let Ok(exe) = std::env::current_exe()
    {
        return exe.starts_with(root.join(SLOTS_DIR));
    }
    false
}

pub fn current_slot() -> Option<Slot> {
    env_nonempty(SLOT_ENV).and_then(|raw| Slot::parse(&raw))
}

pub fn current_generation() -> Option<u64> {
    env_nonempty(GENERATION_ENV).and_then(|raw| raw.parse::<u64>().ok())
}

/// The generation a shim rollback restored this active slot from, when this
/// process is the rolled-back active slot. Reported in `runner.hello`
/// capabilities so the hub accepts it as active instead of demoting it as a
/// stale older generation.
pub fn rollback_from_generation() -> Option<u64> {
    if !enabled() {
        return None;
    }
    let state = runtime_root().and_then(|root| SlotStore::new(root).load_state().ok())?;
    if state.active_slot != state.last_good_slot {
        return None;
    }
    state.rollback_from_generation
}

pub fn current_role() -> Role {
    match ROLE_OVERRIDE.load(Ordering::SeqCst) {
        1 => return Role::Active,
        2 => return Role::Candidate,
        3 => return Role::Draining,
        _ => {}
    }
    env_nonempty(ROLE_ENV)
        .map(|raw| Role::parse(&raw))
        .unwrap_or(Role::Active)
}

/// Process-local role change after a cutover/drain/resume, overriding the
/// env the process was booted with so later reconnects announce the right
/// role in `runner.hello`.
static ROLE_OVERRIDE: AtomicU8 = AtomicU8::new(0);

pub fn set_role(role: Role) {
    let value = match role {
        Role::Active => 1,
        Role::Candidate => 2,
        Role::Draining => 3,
    };
    ROLE_OVERRIDE.store(value, Ordering::SeqCst);
}

/// The slot/generation exposed to agent subprocesses; `None` outside A/B.
pub fn child_identity() -> Option<(String, u64)> {
    if !enabled() {
        return None;
    }
    let state = runtime_root().and_then(|root| SlotStore::new(root).load_state().ok());
    let slot = current_slot()
        .or_else(|| state.as_ref().map(|state| state.active_slot))
        .unwrap_or(Slot::A);
    let generation = current_generation()
        .or_else(|| state.as_ref().map(|state| state.active_generation))
        .unwrap_or(1);
    Some((slot.as_str().to_string(), generation))
}

pub fn confirm_window_ms() -> u64 {
    env_nonempty(CONFIRM_MS_ENV)
        .and_then(|raw| raw.parse::<u64>().ok())
        .unwrap_or(DEFAULT_CONFIRM_MS)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn sha256_file(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let mut file =
        std::fs::File::open(path).map_err(|err| format!("open {}: {err}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| format!("read {}: {err}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn make_executable(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .map_err(|err| format!("chmod {}: {err}", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// Filesystem layout rooted at `<runtime_root>`.
#[derive(Debug, Clone)]
pub struct SlotStore {
    root: PathBuf,
}

impl SlotStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn from_env() -> Result<Self, String> {
        runtime_root().map(Self::new).ok_or_else(|| {
            "no runtime root: set BERRY_RUNTIME_ROOT or BERRY_RUNNER_STATE_DIR".to_string()
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn slots_dir(&self) -> PathBuf {
        self.root.join(SLOTS_DIR)
    }

    pub fn slot_dir(&self, slot: Slot) -> PathBuf {
        self.slots_dir().join(format!("slot-{}", slot.as_str()))
    }

    pub fn slot_bin(&self, slot: Slot) -> PathBuf {
        self.slot_dir(slot).join(RUNNER_BIN)
    }

    pub fn slot_cli(&self, slot: Slot) -> PathBuf {
        self.slot_dir(slot).join(CLI_BIN)
    }

    pub fn manifest_path(&self, slot: Slot) -> PathBuf {
        self.slot_dir(slot).join(MANIFEST_FILE)
    }

    pub fn state_path(&self) -> PathBuf {
        self.root.join(STATE_FILE)
    }

    pub fn current_link(&self) -> PathBuf {
        self.root.join(CURRENT_LINK)
    }

    pub fn run_root(&self) -> PathBuf {
        self.root.join(RUN_DIR)
    }

    pub fn run_dir(&self, generation: u64) -> PathBuf {
        self.run_root().join(format!("gen-{generation}"))
    }

    pub fn gateway_port_file(&self, generation: u64) -> PathBuf {
        self.run_dir(generation).join("gateway.port")
    }

    pub fn shim_socket(&self) -> PathBuf {
        self.root.join(SHIM_SOCK_FILE)
    }

    pub fn ensure_dirs(&self) -> Result<(), String> {
        std::fs::create_dir_all(self.slots_dir())
            .map_err(|err| format!("create {}: {err}", self.slots_dir().display()))?;
        std::fs::create_dir_all(self.run_root())
            .map_err(|err| format!("create {}: {err}", self.run_root().display()))?;
        Ok(())
    }

    pub fn load_state(&self) -> Result<SlotState, String> {
        let raw = std::fs::read_to_string(self.state_path())
            .map_err(|err| format!("read {}: {err}", self.state_path().display()))?;
        serde_json::from_str::<SlotState>(&raw)
            .map_err(|err| format!("parse {}: {err}", self.state_path().display()))
    }

    pub fn load_state_or_none(&self) -> Option<SlotState> {
        self.load_state().ok()
    }

    pub fn save_state(&self, state: &SlotState) -> Result<(), String> {
        self.ensure_dirs()?;
        atomic_write_json(&self.state_path(), state)
    }

    pub fn read_manifest(&self, slot: Slot) -> Result<SlotManifest, String> {
        let raw = std::fs::read_to_string(self.manifest_path(slot))
            .map_err(|err| format!("read {}: {err}", self.manifest_path(slot).display()))?;
        serde_json::from_str::<SlotManifest>(&raw)
            .map_err(|err| format!("parse {}: {err}", self.manifest_path(slot).display()))
    }

    /// Create the initial `slot-a` from the running executable when no slot
    /// state exists yet. Existing layouts are left untouched.
    pub fn ensure_initialized(&self, current_exe: &Path) -> Result<SlotState, String> {
        if let Some(state) = self.load_state_or_none() {
            return Ok(state);
        }
        self.ensure_dirs()?;
        let slot = Slot::A;
        let slot_dir = self.slot_dir(slot);
        let bin = self.slot_bin(slot);
        if !bin.is_file() {
            if slot_dir.exists() {
                let _ = std::fs::remove_dir_all(&slot_dir);
            }
            std::fs::create_dir_all(&slot_dir)
                .map_err(|err| format!("create {}: {err}", slot_dir.display()))?;
            let same_file = current_exe
                .canonicalize()
                .ok()
                .is_some_and(|src| src == bin.canonicalize().unwrap_or_else(|_| bin.clone()));
            if !same_file {
                std::fs::copy(current_exe, &bin).map_err(|err| {
                    format!("copy {} to {}: {err}", current_exe.display(), bin.display())
                })?;
            }
            make_executable(&bin)?;
        }
        let sha = sha256_file(&bin).ok();
        let sibling_cli = current_exe
            .parent()
            .map(|parent| parent.join(CLI_BIN))
            .filter(|path| path.is_file());
        let cli_sha = sibling_cli.as_ref().and_then(|path| {
            let dest = slot_dir.join(CLI_BIN);
            if path != &dest {
                std::fs::copy(path, &dest).ok()?;
                make_executable(&dest).ok()?;
            }
            sha256_file(&dest).ok()
        });
        let manifest = SlotManifest {
            slot,
            sha256: sha,
            cli_sha256: cli_sha,
            version: Some(env!("CARGO_PKG_VERSION").to_string()),
            build_label: crate::upgrade::build_label().map(str::to_string),
            installed_at_ms: now_ms(),
        };
        atomic_write_json(&self.manifest_path(slot), &manifest)?;
        let state = SlotState::initial(slot, 1, now_ms());
        self.switch_current(slot)?;
        self.save_state(&state)?;
        Ok(state)
    }

    /// Atomically point `current` at `slots/slot-<slot>`.
    pub fn switch_current(&self, slot: Slot) -> Result<(), String> {
        let target = PathBuf::from("slots").join(format!("slot-{}", slot.as_str()));
        let link = self.current_link();
        let tmp = self
            .root
            .join(format!(".current.tmp-{}-{}", std::process::id(), now_ms()));
        let _ = std::fs::remove_file(&tmp);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target, &tmp)
                .map_err(|err| format!("symlink {}: {err}", tmp.display()))?;
            if let Err(err) = std::fs::rename(&tmp, &link) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!(
                    "rename {} -> {}: {err}",
                    tmp.display(),
                    link.display()
                ));
            }
        }
        #[cfg(not(unix))]
        {
            // Windows has no symlink privilege guarantee here; the state file
            // remains the source of truth and shim decides the slot to launch.
            let _ = (target, tmp);
            let _ = std::fs::write(&link, slot.as_str());
        }
        Ok(())
    }

    /// Copy `source_build` into the inactive slot and record it as the booting
    /// candidate. Returns `(slot, generation, state)`.
    pub fn install_candidate(
        &self,
        source_build: &Path,
        sha256: &str,
        version: Option<&str>,
    ) -> Result<(Slot, u64, SlotState), String> {
        self.install_candidate_with(source_build, sha256, version, None)
    }

    /// Install a signed dual-binary package (`berry-runner` + `berry`) into
    /// the inactive slot atomically: both executables are staged and verified
    /// against the signed manifest before the slot directory is swapped.
    pub fn install_candidate_bundle(
        &self,
        runner_source: &Path,
        cli_source: &Path,
        sha256: &str,
        cli_sha256: &str,
        version: Option<&str>,
    ) -> Result<(Slot, u64, SlotState), String> {
        self.install_candidate_with(
            runner_source,
            sha256,
            version,
            Some((cli_source, cli_sha256)),
        )
    }

    /// Whether a slot already carries its sibling `berry` CLI.
    pub fn slot_has_cli(&self, slot: Slot) -> bool {
        self.slot_dir(slot).join(CLI_BIN).is_file()
    }

    fn install_candidate_with(
        &self,
        source_build: &Path,
        sha256: &str,
        version: Option<&str>,
        cli_bundle: Option<(&Path, &str)>,
    ) -> Result<(Slot, u64, SlotState), String> {
        let mut state = self.load_state_or_none().ok_or_else(|| {
            "runtime slot layout is not initialized (no slot-state.json)".to_string()
        })?;
        let slot = state.active_slot.other();
        let generation = state
            .active_generation
            .max(state.candidate_generation.unwrap_or(0))
            .saturating_add(1);
        self.ensure_dirs()?;
        let stage_dir = self.slots_dir().join(format!(
            ".slot-{}-staging-{}-{}",
            slot.as_str(),
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&stage_dir);
        std::fs::create_dir_all(&stage_dir)
            .map_err(|err| format!("create {}: {err}", stage_dir.display()))?;
        let staged_bin = stage_dir.join(RUNNER_BIN);
        let copy_result = std::fs::copy(source_build, &staged_bin)
            .map_err(|err| format!("copy build into {}: {err}", staged_bin.display()));
        if let Err(err) = copy_result {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(err);
        }
        if let Err(err) = make_executable(&staged_bin) {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(err);
        }
        let actual_sha = sha256_file(&staged_bin)?;
        if !actual_sha.eq_ignore_ascii_case(sha256.trim()) {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(format!(
                "staged build hash {actual_sha} does not match expected {}",
                sha256.trim()
            ));
        }
        let cli_sha = if let Some((cli_source, expected_cli_sha)) = cli_bundle {
            let staged_cli = stage_dir.join(CLI_BIN);
            if let Err(err) = std::fs::copy(cli_source, &staged_cli) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(format!("copy berry CLI into slot: {err}"));
            }
            if let Err(err) = make_executable(&staged_cli) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(err);
            }
            let actual_cli_sha = match sha256_file(&staged_cli) {
                Ok(sha) => sha,
                Err(err) => {
                    let _ = std::fs::remove_dir_all(&stage_dir);
                    return Err(err);
                }
            };
            if !actual_cli_sha.eq_ignore_ascii_case(expected_cli_sha.trim()) {
                let _ = std::fs::remove_dir_all(&stage_dir);
                return Err(format!(
                    "staged berry CLI hash {actual_cli_sha} does not match expected {}",
                    expected_cli_sha.trim()
                ));
            }
            Some(actual_cli_sha)
        } else {
            // Keep the sibling CLI if one sits beside the running runtime.
            if let Ok(exe) = std::env::current_exe()
                && let Some(parent) = exe.parent()
            {
                let sibling_cli = parent.join(CLI_BIN);
                if sibling_cli.is_file() {
                    let dest = stage_dir.join(CLI_BIN);
                    if std::fs::copy(&sibling_cli, &dest).is_ok() {
                        let _ = make_executable(&dest);
                    }
                }
            }
            None
        };
        let manifest = SlotManifest {
            slot,
            sha256: Some(actual_sha.clone()),
            cli_sha256: cli_sha,
            version: version.map(str::to_string),
            build_label: crate::upgrade::build_label().map(str::to_string),
            installed_at_ms: now_ms(),
        };
        atomic_write_json(&stage_dir.join(MANIFEST_FILE), &manifest)?;
        let target_dir = self.slot_dir(slot);
        let backup_dir = self.slots_dir().join(format!(
            ".slot-{}-old-{}-{}",
            slot.as_str(),
            std::process::id(),
            now_ms()
        ));
        let had_target = target_dir.exists();
        if had_target && let Err(err) = std::fs::rename(&target_dir, &backup_dir) {
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(format!("move old slot {}: {err}", target_dir.display()));
        }
        if let Err(err) = std::fs::rename(&stage_dir, &target_dir) {
            if had_target {
                let _ = std::fs::rename(&backup_dir, &target_dir);
            }
            let _ = std::fs::remove_dir_all(&stage_dir);
            return Err(format!("install slot {}: {err}", target_dir.display()));
        }
        if had_target {
            let _ = std::fs::remove_dir_all(&backup_dir);
        }
        state.candidate_slot = Some(slot);
        state.candidate_generation = Some(generation);
        state.phase = "candidate_booting".to_string();
        state.confirmed = false;
        state.candidate_boot_attempts = 1;
        state.last_rollback_reason = None;
        state.rollback_from_generation = None;
        state.updated_at_ms = now_ms();
        self.save_state(&state)?;
        let _ = std::fs::create_dir_all(self.run_dir(generation));
        Ok((slot, generation, state))
    }

    /// Switch `current` to the candidate slot and record the cutover as
    /// confirming (not yet confirmed).
    pub fn record_cutover(&self, slot: Slot, generation: u64) -> Result<SlotState, String> {
        let mut state = self.load_state()?;
        let previous_slot = state.active_slot;
        let previous_generation = state.active_generation;
        if state.candidate_slot != Some(slot) || state.candidate_generation != Some(generation) {
            // Tolerate a repeated/late cutover for the same slot/gen.
            if state.active_slot != slot || state.active_generation != generation {
                return Err(format!(
                    "cutover to slot {} gen {} does not match pending candidate {:?}/{:?}",
                    slot.as_str(),
                    generation,
                    state.candidate_slot,
                    state.candidate_generation
                ));
            }
        }
        if state.active_slot != slot || state.active_generation != generation {
            state.last_good_slot = previous_slot;
            state.last_good_generation = previous_generation;
        }
        state.active_slot = slot;
        state.active_generation = generation;
        state.candidate_slot = None;
        state.candidate_generation = None;
        state.phase = "cutover_confirming".to_string();
        state.confirmed = false;
        state.updated_at_ms = now_ms();
        self.switch_current(slot)?;
        self.save_state(&state)?;
        Ok(state)
    }

    /// Mark the active slot as healthy/confirmed after the confirmation window.
    pub fn confirm_active(&self, slot: Slot, generation: u64) -> Result<SlotState, String> {
        let mut state = self.load_state()?;
        if state.active_slot != slot || state.active_generation != generation {
            return Err(format!(
                "confirm mismatch: active is slot {} gen {}, not slot {} gen {}",
                state.active_slot.as_str(),
                state.active_generation,
                slot.as_str(),
                generation
            ));
        }
        state.confirmed = true;
        state.last_good_slot = slot;
        state.last_good_generation = generation;
        state.phase = "idle".to_string();
        state.candidate_slot = None;
        state.candidate_generation = None;
        state.updated_at_ms = now_ms();
        self.save_state(&state)?;
        Ok(state)
    }

    /// Roll back an unconfirmed candidate to `last_good_slot`.
    pub fn rollback_candidate(&self) -> Result<SlotState, String> {
        let mut state = self.load_state()?;
        let rolled_back_from = state.active_generation;
        let good_slot = state.last_good_slot;
        if state.confirmed && state.active_slot == good_slot {
            return Ok(state);
        }
        if state.active_slot != good_slot {
            state.active_slot = good_slot;
        }
        if state.last_good_generation > 0 {
            state.active_generation = state.last_good_generation;
        }
        state.candidate_slot = None;
        state.candidate_generation = None;
        state.phase = "idle".to_string();
        state.confirmed = true;
        state.last_rollback_reason = Some("rollback_candidate".to_string());
        if rolled_back_from > state.active_generation {
            state.rollback_from_generation = Some(rolled_back_from);
        }
        state.updated_at_ms = now_ms();
        self.switch_current(good_slot)?;
        self.save_state(&state)?;
        Ok(state)
    }
}

/// Send one JSON-line command to the shim control socket, if present.
pub fn shim_notify(command: serde_json::Value) -> Result<Option<String>, String> {
    let Some(sock_path) = env_nonempty(SHIM_SOCK_ENV)
        .map(PathBuf::from)
        .or_else(|| runtime_root().map(|root| root.join(SHIM_SOCK_FILE)))
    else {
        return Ok(None);
    };
    #[cfg(unix)]
    {
        use std::io::{BufRead, BufReader, Write};
        let mut stream = std::os::unix::net::UnixStream::connect(&sock_path)
            .map_err(|err| format!("connect shim socket {}: {err}", sock_path.display()))?;
        let mut line = serde_json::to_string(&command).map_err(|err| err.to_string())?;
        line.push('\n');
        stream
            .write_all(line.as_bytes())
            .map_err(|err| format!("write shim socket: {err}"))?;
        let _ = stream.set_read_timeout(Some(std::time::Duration::from_millis(500)));
        let mut reader = BufReader::new(stream);
        let mut reply = String::new();
        let _ = reader.read_line(&mut reply);
        Ok((!reply.trim().is_empty()).then_some(reply))
    }
    #[cfg(not(unix))]
    {
        let _ = sock_path;
        Ok(None)
    }
}

/// Notify the shim that a candidate process is ready to boot; if no shim
/// socket is present, spawn the candidate binary directly (development/tests).
pub fn launch_candidate(slot: Slot, generation: u64) -> Result<(), String> {
    if let Ok(Some(_)) = shim_notify(serde_json::json!({
        "cmd": "stage_ready",
        "slot": slot.as_str(),
        "generation": generation,
    })) {
        return Ok(());
    }
    if env_nonempty(SHIM_SOCK_ENV).is_some() {
        return Err("shim control socket is configured but did not accept stage_ready".to_string());
    }
    let store = SlotStore::from_env()?;
    let bin = store.slot_bin(slot);
    if !bin.is_file() {
        return Err(format!("candidate slot binary missing: {}", bin.display()));
    }
    let run_dir = store.run_dir(generation);
    std::fs::create_dir_all(&run_dir)
        .map_err(|err| format!("create {}: {err}", run_dir.display()))?;
    let mut cmd = std::process::Command::new(&bin);
    cmd.env("SUDO_ASKPASS", "/bin/false");
    // Preserve the original `run ...` arguments for a direct spawn.
    cmd.args(std::env::args_os().skip(1));
    cmd.env(ROLE_ENV, Role::Candidate.as_str())
        .env(SLOT_ENV, slot.as_str())
        .env(GENERATION_ENV, generation.to_string())
        .env(AB_ENV, "1")
        .env(ROOT_ENV, store.root())
        .env(RUN_DIR_ENV, &run_dir)
        .env("BERRY_RUNNER_SPOOL_DIR", run_dir.join("spool"))
        .env("BERRY_RUNNER_MODEL_GATEWAY_BIND", "127.0.0.1:0")
        .env(GATEWAY_PORT_FILE_ENV, store.gateway_port_file(generation));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit());
    let _child = cmd
        .spawn()
        .map_err(|err| format!("spawn candidate {}: {err}", bin.display()))?;
    Ok(())
}

/// Wait for the confirmation window, then persist `confirmed` and notify shim.
/// Runs in a detached task for a candidate that just received `hub.cutover`.
pub fn spawn_confirmation(slot: Slot, generation: u64) {
    tokio::spawn(async move {
        let window = confirm_window_ms();
        tokio::time::sleep(std::time::Duration::from_millis(window)).await;
        let store = match SlotStore::from_env() {
            Ok(store) => store,
            Err(err) => {
                tracing::warn!(error = %err, "cannot resolve runtime slot store for confirmation");
                return;
            }
        };
        match store.confirm_active(slot, generation) {
            Ok(_) => {
                tracing::info!(
                    slot = slot.as_str(),
                    generation,
                    confirm_ms = window,
                    "A/B runtime candidate confirmed active"
                );
                let _ = shim_notify(serde_json::json!({
                    "cmd": "confirm",
                    "slot": slot.as_str(),
                    "generation": generation,
                }));
            }
            Err(err) => {
                tracing::warn!(
                    slot = slot.as_str(),
                    generation,
                    error = %err,
                    "A/B runtime confirmation could not be persisted"
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "berry-ab-test-{}-{tag}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn write_fake(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn slot_name_round_trips_and_flips() {
        assert_eq!(Slot::parse("a"), Some(Slot::A));
        assert_eq!(Slot::parse(" B "), Some(Slot::B));
        assert_eq!(Slot::parse("c"), None);
        assert_eq!(Slot::A.other(), Slot::B);
        assert_eq!(Slot::B.other(), Slot::A);
        assert_eq!(Role::parse("candidate"), Role::Candidate);
        assert_eq!(Role::parse("draining"), Role::Draining);
        assert_eq!(Role::parse(""), Role::Active);
    }

    #[test]
    fn initializes_slot_a_and_switches_current_symlink() {
        let root = temp_root("init");
        let store = SlotStore::new(&root);
        let cur = root.join("current-bin");
        write_fake(&cur, b"runner-v1");
        let state = store.ensure_initialized(&cur).unwrap();
        assert_eq!(state.active_slot, Slot::A);
        assert_eq!(state.active_generation, 1);
        assert!(state.confirmed);
        assert_eq!(
            std::fs::read(store.slot_bin(Slot::A)).unwrap(),
            b"runner-v1"
        );
        let link = std::fs::read_link(store.current_link()).unwrap();
        assert_eq!(link, PathBuf::from("slots/slot-a"));
        let manifest = store.read_manifest(Slot::A).unwrap();
        assert_eq!(manifest.slot, Slot::A);
        assert_eq!(
            manifest.sha256.as_deref(),
            Some(sha256_file(&store.slot_bin(Slot::A)).unwrap().as_str())
        );
        // Idempotent: a second call keeps the existing state.
        let again = store.ensure_initialized(&cur).unwrap();
        assert_eq!(again, state);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn stages_candidate_in_inactive_slot_then_cutover_and_confirm() {
        let root = temp_root("stage");
        let store = SlotStore::new(&root);
        let cur = root.join("current-bin");
        write_fake(&cur, b"runner-v1");
        store.ensure_initialized(&cur).unwrap();

        let build = root.join("incoming.bin");
        write_fake(&build, b"runner-v2");
        let sha = sha256_file(&build).unwrap();
        let (slot, generation, state) = store.install_candidate(&build, &sha, Some("v2")).unwrap();
        assert_eq!(slot, Slot::B);
        assert_eq!(generation, 2);
        assert_eq!(state.candidate_slot, Some(Slot::B));
        assert_eq!(state.candidate_generation, Some(2));
        assert_eq!(state.phase, "candidate_booting");
        assert!(!state.confirmed);
        assert_eq!(
            std::fs::read(store.slot_bin(Slot::B)).unwrap(),
            b"runner-v2"
        );
        assert_eq!(
            std::fs::read(store.slot_bin(Slot::A)).unwrap(),
            b"runner-v1"
        );
        assert_eq!(
            std::fs::read_link(store.current_link()).unwrap(),
            PathBuf::from("slots/slot-a"),
            "current must stay on the old slot until cutover"
        );

        let cutover = store.record_cutover(Slot::B, 2).unwrap();
        assert_eq!(cutover.active_slot, Slot::B);
        assert_eq!(cutover.active_generation, 2);
        assert_eq!(cutover.last_good_slot, Slot::A);
        assert_eq!(cutover.last_good_generation, 1);
        assert_eq!(cutover.phase, "cutover_confirming");
        assert!(!cutover.confirmed);
        assert_eq!(
            std::fs::read_link(store.current_link()).unwrap(),
            PathBuf::from("slots/slot-b")
        );

        let confirmed = store.confirm_active(Slot::B, 2).unwrap();
        assert!(confirmed.confirmed);
        assert_eq!(confirmed.phase, "idle");
        assert_eq!(confirmed.last_good_slot, Slot::B);
        assert_eq!(confirmed.last_good_generation, 2);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unconfirmed_cutover_rolls_back_to_last_good_generation() {
        let root = temp_root("rollback");
        let store = SlotStore::new(&root);
        let cur = root.join("current-bin");
        write_fake(&cur, b"runner-v1");
        store.ensure_initialized(&cur).unwrap();
        let build = root.join("incoming.bin");
        write_fake(&build, b"runner-v2");
        let sha = sha256_file(&build).unwrap();
        store.install_candidate(&build, &sha, Some("v2")).unwrap();
        store.record_cutover(Slot::B, 2).unwrap();
        let rolled = store.rollback_candidate().unwrap();
        assert_eq!(rolled.active_slot, Slot::A);
        assert_eq!(rolled.active_generation, 1);
        assert_eq!(rolled.candidate_slot, None);
        assert_eq!(rolled.phase, "idle");
        assert!(rolled.confirmed);
        assert_eq!(
            rolled.last_rollback_reason.as_deref(),
            Some("rollback_candidate")
        );
        assert_eq!(rolled.rollback_from_generation, Some(2));
        assert_eq!(
            std::fs::read_link(store.current_link()).unwrap(),
            PathBuf::from("slots/slot-a")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn installing_a_new_candidate_clears_the_previous_rollback_marker() {
        let root = temp_root("rollback-clear");
        let store = SlotStore::new(&root);
        let cur = root.join("current-bin");
        write_fake(&cur, b"runner-v1");
        store.ensure_initialized(&cur).unwrap();
        let build = root.join("incoming.bin");
        write_fake(&build, b"runner-v2");
        let sha = sha256_file(&build).unwrap();
        store.install_candidate(&build, &sha, Some("v2")).unwrap();
        store.record_cutover(Slot::B, 2).unwrap();
        assert_eq!(
            store.rollback_candidate().unwrap().rollback_from_generation,
            Some(2)
        );

        let next = root.join("incoming-v3.bin");
        write_fake(&next, b"runner-v3");
        let sha = sha256_file(&next).unwrap();
        let (_, generation, state) = store.install_candidate(&next, &sha, Some("v3")).unwrap();
        assert_eq!(
            generation, 2,
            "next candidate after rollback is gen 2 again"
        );
        assert_eq!(state.rollback_from_generation, None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn install_rejects_wrong_hash_without_touching_existing_slots() {
        let root = temp_root("badsig");
        let store = SlotStore::new(&root);
        let cur = root.join("current-bin");
        write_fake(&cur, b"runner-v1");
        store.ensure_initialized(&cur).unwrap();
        let build = root.join("incoming.bin");
        write_fake(&build, b"evil");
        let err = store
            .install_candidate(
                &build,
                "0000000000000000000000000000000000000000000000000000000000000000",
                None,
            )
            .unwrap_err();
        assert!(err.contains("does not match"), "{err}");
        assert!(!store.slot_dir(Slot::B).exists());
        let state = store.load_state().unwrap();
        assert_eq!(state.active_slot, Slot::A);
        assert_eq!(state.candidate_slot, None);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn slot_state_json_uses_camel_case_and_tolerates_optional_fields() {
        let state = SlotState::initial(Slot::A, 7, 100);
        let text = serde_json::to_string(&state).unwrap();
        assert!(text.contains("\"activeSlot\":\"a\""), "{text}");
        assert!(text.contains("\"activeGeneration\":7"), "{text}");
        assert!(text.contains("\"lastGoodGeneration\":7"), "{text}");
        let parsed: SlotState = serde_json::from_str(
            r#"{"schemaVersion":1,"activeSlot":"b","activeGeneration":4,"phase":"idle","confirmed":true,"lastGoodSlot":"b","updatedAtMs":1}"#,
        )
        .unwrap();
        assert_eq!(parsed.active_slot, Slot::B);
        assert_eq!(parsed.candidate_slot, None);
        assert_eq!(parsed.last_good_generation, 0);
    }

    #[test]
    fn install_candidate_bundle_stages_runner_and_cli_together() {
        let root = temp_root("bundle");
        let store = SlotStore::new(&root);
        let cur = root.join("current-bin");
        write_fake(&cur, b"runner-v1");
        store.ensure_initialized(&cur).unwrap();
        let runner = root.join("incoming-runner");
        write_fake(&runner, b"runner-v2");
        let cli = root.join("incoming-cli");
        write_fake(&cli, b"cli-v2");
        let sha = sha256_file(&runner).unwrap();
        let cli_sha = sha256_file(&cli).unwrap();

        let (slot, generation, state) = store
            .install_candidate_bundle(&runner, &cli, &sha, &cli_sha, Some("v2"))
            .unwrap();
        assert_eq!(slot, Slot::B);
        assert_eq!(generation, 2);
        assert_eq!(state.phase, "candidate_booting");
        assert_eq!(
            std::fs::read(store.slot_dir(Slot::B).join(RUNNER_BIN)).unwrap(),
            b"runner-v2"
        );
        assert_eq!(
            std::fs::read(store.slot_dir(Slot::B).join(CLI_BIN)).unwrap(),
            b"cli-v2"
        );
        assert!(store.slot_has_cli(Slot::B));
        let manifest = store.read_manifest(Slot::B).unwrap();
        assert_eq!(manifest.sha256.as_deref(), Some(sha.as_str()));
        assert_eq!(manifest.cli_sha256.as_deref(), Some(cli_sha.as_str()));

        // A wrong CLI hash refuses the whole bundle before the slot swaps.
        let bad_cli = root.join("incoming-bad-cli");
        write_fake(&bad_cli, b"tampered");
        let err = store
            .install_candidate_bundle(&runner, &bad_cli, &sha, &cli_sha, Some("v3"))
            .unwrap_err();
        assert!(err.contains("does not match"), "{err}");
        assert_eq!(store.load_state().unwrap().active_slot, Slot::A);
        let _ = std::fs::remove_dir_all(&root);
    }
}
