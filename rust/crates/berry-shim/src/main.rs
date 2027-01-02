//! `berry-shim` — the immutable boot shim for Berry Bot Runtime A/B slots.
//!
//! The OS service (launchd / systemd) supervises this tiny process, never a
//! runner binary directly. The shim reads `slot-state.json`, starts the active
//! slot, and accepts a few JSON-line commands on `<runtime_root>/shim.sock`:
//!
//! - `{"cmd":"stage_ready","slot":"b","generation":2}` — spawn the candidate
//!   binary from that slot (with its own `run/gen-<N>` runtime directory and a
//!   dynamic loopback gateway port);
//! - `{"cmd":"promoted","slot":"b","generation":2}` — the candidate was cut
//!   over by the hub; the old child is retiring and is not restarted when it
//!   exits;
//! - `{"cmd":"confirm","slot":"b","generation":2}` — the candidate survived
//!   its confirmation window; it is the new long-lived active child.
//!
//! If a promoted candidate exits before confirmation, the shim rolls the
//! on-disk `slot-state.json` + `current` link back to `lastGoodSlot` and
//! restarts it if the old active child has already drained away.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

const ROOT_ENV: &str = "BERRY_RUNTIME_ROOT";
const STATE_FILE_ENV: &str = "BERRY_RUNTIME_STATE_DIR";
const LEGACY_STATE_FILE_ENV: &str = "BERRY_RUNNER_STATE_DIR";
const SLOT_STATE_FILE: &str = "slot-state.json";
const SLOTS_DIR: &str = "slots";
const RUN_DIR: &str = "run";
const CURRENT_LINK: &str = "current";
const SHIM_SOCK_FILE: &str = "shim.sock";
/// The single Berry Bot executable inside each slot (`2.2-W0-12`).
const BOT_BIN: &str = "berry-bot";
/// Legacy boolean/run args no longer needed; retained for old slot binaries.
const LEGACY_RUNNER_BIN: &str = "berry-runner";
/// Compatibility symlink so agents invoking `berry` reach `berry-bot`.
const CLI_BIN: &str = "berry";
const MANIFEST_FILE: &str = "manifest.json";
const SOCKET_ENV: &str = "BERRY_RUNTIME_SHIM_SOCK";

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_sig: i32) {
    STOP.store(true, Ordering::SeqCst);
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Slot {
    A,
    B,
}

impl Slot {
    fn as_str(self) -> &'static str {
        match self {
            Slot::A => "a",
            Slot::B => "b",
        }
    }
    fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "a" => Some(Slot::A),
            "b" => Some(Slot::B),
            _ => None,
        }
    }
    fn other(self) -> Self {
        match self {
            Slot::A => Slot::B,
            Slot::B => Slot::A,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SlotState {
    #[serde(default = "schema_version")]
    schema_version: u32,
    active_slot: Slot,
    active_generation: u64,
    #[serde(default)]
    candidate_slot: Option<Slot>,
    #[serde(default)]
    candidate_generation: Option<u64>,
    #[serde(default)]
    phase: String,
    #[serde(default)]
    confirmed: bool,
    #[serde(default)]
    candidate_boot_attempts: u32,
    last_good_slot: Slot,
    #[serde(default)]
    last_good_generation: u64,
    #[serde(default)]
    last_rollback_reason: Option<String>,
    #[serde(default)]
    rollback_from_generation: Option<u64>,
    #[serde(default)]
    updated_at_ms: i64,
}

fn schema_version() -> u32 {
    1
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct Layout {
    root: PathBuf,
}

impl Layout {
    fn new(root: PathBuf) -> Self {
        Self { root }
    }

    fn slots_dir(&self) -> PathBuf {
        self.root.join(SLOTS_DIR)
    }
    fn slot_dir(&self, slot: Slot) -> PathBuf {
        self.slots_dir().join(format!("slot-{}", slot.as_str()))
    }
    fn slot_bin(&self, slot: Slot) -> PathBuf {
        self.slot_dir(slot).join(BOT_BIN)
    }
    fn legacy_slot_bin(&self, slot: Slot) -> PathBuf {
        self.slot_dir(slot).join(LEGACY_RUNNER_BIN)
    }
    /// `(executable, is_unified_berry_bot)` for the slot.
    fn launch_target(&self, slot: Slot) -> Option<(PathBuf, bool)> {
        let bot = self.slot_bin(slot);
        if bot.is_file() {
            return Some((bot, true));
        }
        let legacy = self.legacy_slot_bin(slot);
        if legacy.is_file() {
            return Some((legacy, false));
        }
        None
    }
    fn state_path(&self) -> PathBuf {
        self.root.join(SLOT_STATE_FILE)
    }
    fn current_link(&self) -> PathBuf {
        self.root.join(CURRENT_LINK)
    }
    fn run_dir(&self, generation: u64) -> PathBuf {
        self.root.join(RUN_DIR).join(format!("gen-{generation}"))
    }
    fn socket_path(&self) -> PathBuf {
        let primary = self.root.join(SHIM_SOCK_FILE);
        #[cfg(unix)]
        {
            // macOS (104) and Linux (108) sockaddr_un path limits: a long
            // runtime root would otherwise make bind fail and orphan the
            // active child. Use a short stable hash under /tmp instead.
            if primary.as_os_str().len() > 90 {
                use std::hash::{Hash, Hasher};
                let mut hasher = std::collections::hash_map::DefaultHasher::new();
                self.root.as_os_str().hash(&mut hasher);
                return PathBuf::from(format!("/tmp/berry-shim-{:016x}.sock", hasher.finish()));
            }
        }
        primary
    }
    fn load_state(&self) -> Result<SlotState, String> {
        let raw = std::fs::read_to_string(self.state_path())
            .map_err(|err| format!("read {}: {err}", self.state_path().display()))?;
        serde_json::from_str(&raw).map_err(|err| format!("parse slot-state: {err}"))
    }
    fn save_state(&self, state: &SlotState) -> Result<(), String> {
        let _ = std::fs::create_dir_all(&self.root);
        let text = serde_json::to_string_pretty(state).map_err(|err| err.to_string())?;
        let tmp = self.root.join(format!(
            ".{SLOT_STATE_FILE}.tmp-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::write(&tmp, text).map_err(|err| format!("write {}: {err}", tmp.display()))?;
        std::fs::rename(&tmp, self.state_path())
            .map_err(|err| format!("rename slot-state: {err}"))?;
        Ok(())
    }
    fn switch_current(&self, slot: Slot) -> Result<(), String> {
        let target = PathBuf::from(SLOTS_DIR).join(format!("slot-{}", slot.as_str()));
        let tmp = self
            .root
            .join(format!(".current.tmp-{}-{}", std::process::id(), now_ms()));
        let _ = std::fs::remove_file(&tmp);
        std::os::unix::fs::symlink(&target, &tmp).map_err(|err| format!("symlink: {err}"))?;
        std::fs::rename(&tmp, self.current_link())
            .map_err(|err| format!("rename current link: {err}"))?;
        Ok(())
    }
    fn install_initial(&self, source: &Path) -> Result<SlotState, String> {
        let slot_dir = self.slot_dir(Slot::A);
        std::fs::create_dir_all(&slot_dir)
            .map_err(|err| format!("create {}: {err}", slot_dir.display()))?;
        let bin = self.slot_bin(Slot::A);
        if source.canonicalize().ok() != bin.canonicalize().ok() {
            std::fs::copy(source, &bin)
                .map_err(|err| format!("copy {} to {}: {err}", source.display(), bin.display()))?;
        }
        chmod_exec(&bin);
        let cli_link = slot_dir.join(CLI_BIN);
        let _ = std::fs::remove_file(&cli_link);
        std::os::unix::fs::symlink(BOT_BIN, &cli_link)
            .map_err(|err| format!("symlink {} -> {BOT_BIN}: {err}", cli_link.display()))?;
        let manifest = serde_json::json!({
            "slot": "a",
            "installedAtMs": now_ms(),
        });
        let _ = std::fs::write(
            self.slot_dir(Slot::A).join(MANIFEST_FILE),
            serde_json::to_string_pretty(&manifest).unwrap_or_default(),
        );
        let state = SlotState {
            schema_version: 1,
            active_slot: Slot::A,
            active_generation: 1,
            candidate_slot: None,
            candidate_generation: None,
            phase: "idle".to_string(),
            confirmed: true,
            candidate_boot_attempts: 0,
            last_good_slot: Slot::A,
            last_good_generation: 1,
            last_rollback_reason: None,
            rollback_from_generation: None,
            updated_at_ms: now_ms(),
        };
        self.switch_current(Slot::A)?;
        self.save_state(&state)?;
        Ok(state)
    }
}

fn chmod_exec(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
}

struct RunningChild {
    slot: Slot,
    generation: u64,
    role: &'static str,
    promoted: bool,
    retiring: bool,
    child: Child,
    started: Instant,
}

impl RunningChild {
    fn pid(&self) -> u32 {
        self.child.id()
    }
}

/// A tiny queue of control messages read from the shim socket.
fn spawn_socket_listener(
    socket_path: PathBuf,
    tx: std::sync::mpsc::Sender<Value>,
    stop: &'static AtomicBool,
) -> Result<(), String> {
    let _ = std::fs::remove_file(&socket_path);
    let listener = UnixListener::bind(&socket_path)
        .map_err(|err| format!("bind shim socket {}: {err}", socket_path.display()))?;
    let _ = std::fs::set_permissions(
        &socket_path,
        std::os::unix::fs::PermissionsExt::from_mode(0o600),
    );
    std::thread::spawn(move || {
        let _ = listener.set_nonblocking(true);
        while !stop.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => handle_client(stream, &tx),
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(_) => break,
            }
        }
    });
    Ok(())
}

fn handle_client(stream: UnixStream, tx: &std::sync::mpsc::Sender<Value>) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let mut reader = BufReader::new(&stream);
    let mut line = String::new();
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
        return;
    };
    let reply = match tx.send(value) {
        Ok(()) => serde_json::json!({"ok": true}),
        Err(_) => serde_json::json!({"ok": false, "error": "shim stopping"}),
    };
    let mut stream = stream;
    let _ = stream.write_all(format!("{}\n", reply).as_bytes());
}

fn find_root(args: &[String]) -> Result<(PathBuf, Vec<String>), String> {
    let mut root = std::env::var(ROOT_ENV)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let mut pass = Vec::new();
    let mut it = args.iter();
    while let Some(arg) = it.next() {
        if arg == "--root" || arg == "--runtime-root" {
            let Some(value) = it.next() else {
                return Err("--root needs a path".to_string());
            };
            root = Some(PathBuf::from(value));
        } else if let Some(value) = arg.strip_prefix("--root=") {
            root = Some(PathBuf::from(value));
        } else if arg == "--" {
            pass.extend(it.by_ref().cloned());
            break;
        } else {
            pass.push(arg.clone());
        }
    }
    if root.is_none() {
        root = std::env::var(STATE_FILE_ENV)
            .ok()
            .or_else(|| std::env::var(LEGACY_STATE_FILE_ENV).ok())
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .map(|v| PathBuf::from(v).join("runtime"));
    }
    if root.is_none() {
        root = std::env::var("HOME").ok().map(|h| {
            let home = PathBuf::from(h);
            let canonical = home.join(".berry");
            let legacy = home.join(".berry-runner");
            if canonical.exists() || !legacy.exists() {
                canonical.join("runtime")
            } else {
                legacy.join("runtime")
            }
        });
    }
    let root = root.ok_or_else(|| "cannot determine runtime root".to_string())?;
    Ok((root, pass))
}

fn spawn_slot(
    layout: &Layout,
    slot: Slot,
    generation: u64,
    role: &'static str,
    pass_args: &[String],
) -> Result<RunningChild, String> {
    let (bin, is_bot) = layout
        .launch_target(slot)
        .ok_or_else(|| format!("slot binary missing in {}", layout.slot_dir(slot).display()))?;
    let run_dir = layout.run_dir(generation);
    std::fs::create_dir_all(&run_dir)
        .map_err(|err| format!("create {}: {err}", run_dir.display()))?;
    let mut command = Command::new(&bin);
    let effective_args: Vec<String> = if pass_args.is_empty() {
        vec!["run".to_string()]
    } else {
        pass_args.to_vec()
    };
    if is_bot {
        if effective_args.first().map(String::as_str) != Some("runtime") {
            command.arg("runtime");
        }
        command.args(&effective_args);
    } else {
        command.args(&effective_args);
    }
    let mut set_env = |key: &str, value: String| {
        command.env(key, &value);
        if let Some(suffix) = key.strip_prefix("BERRY_RUNTIME_") {
            command.env(format!("BERRY_RUNNER_{suffix}"), &value);
        } else if let Some(suffix) = key.strip_prefix("BERRY_RUNNER_") {
            command.env(format!("BERRY_RUNTIME_{suffix}"), &value);
        }
    };
    set_env(ROOT_ENV, layout.root.display().to_string());
    set_env("BERRY_RUNTIME_AB", "1".to_string());
    set_env(SOCKET_ENV, layout.socket_path().display().to_string());
    set_env("BERRY_RUNTIME_SLOT", slot.as_str().to_string());
    set_env("BERRY_RUNTIME_GENERATION", generation.to_string());
    set_env("BERRY_RUNTIME_ROLE", role.to_string());
    set_env("BERRY_RUNTIME_RUN_DIR", run_dir.display().to_string());
    if role == "candidate" || (role == "active" && generation > 1) {
        set_env(
            "BERRY_RUNTIME_SPOOL_DIR",
            run_dir.join("spool").display().to_string(),
        );
        set_env(
            "BERRY_RUNTIME_MODEL_GATEWAY_BIND",
            "127.0.0.1:0".to_string(),
        );
        set_env(
            "BERRY_RUNTIME_MODEL_GATEWAY_PORT_FILE",
            run_dir.join("gateway.port").display().to_string(),
        );
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    use std::os::unix::process::CommandExt;
    let child = command
        .process_group(0)
        .spawn()
        .map_err(|err| format!("spawn slot {}: {err}", bin.display()))?;
    Ok(RunningChild {
        slot,
        generation,
        role,
        promoted: false,
        retiring: false,
        child,
        started: Instant::now(),
    })
}

fn main() {
    unsafe {
        libc::signal(libc::SIGTERM, on_signal as *const () as usize);
        libc::signal(libc::SIGINT, on_signal as *const () as usize);
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "install") {
        if let Err(err) = install_command(&args[1..]) {
            eprintln!("berry-shim install: {err}");
            std::process::exit(1);
        }
        return;
    }
    if args.first().is_some_and(|a| a == "--help" || a == "-h") {
        println!(
            "berry-shim [--root PATH] [run] [runtime args...]\n\
             berry-shim install <berry-bot> [--root PATH]"
        );
        return;
    }
    if let Err(err) = supervise(args) {
        eprintln!("berry-shim: {err}");
        std::process::exit(1);
    }
}

fn install_command(args: &[String]) -> Result<(), String> {
    let mut source: Option<PathBuf> = None;
    let mut root: Option<PathBuf> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            // Legacy flag accepted during migration; the CLI is built into
            // berry-bot (a `berry` symlink is created in the slot).
            "--cli" => {
                let _ = iter.next();
            }
            "--root" | "--runtime-root" => root = iter.next().map(PathBuf::from),
            other if other.starts_with("--root=") => {
                root = Some(PathBuf::from(&other["--root=".len()..]));
            }
            other => {
                if source.is_none() {
                    source = Some(PathBuf::from(other));
                }
            }
        }
    }
    let source = source.ok_or_else(|| "install needs a berry-bot path".to_string())?;
    let root = root
        .or_else(|| {
            std::env::var(ROOT_ENV)
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| PathBuf::from(".").join("runtime"));
    let layout = Layout::new(root);
    let state = layout.install_initial(&source)?;
    println!(
        "installed slot-{} gen {} at {}",
        state.active_slot.as_str(),
        state.active_generation,
        layout.root.display()
    );
    Ok(())
}

fn supervise(args: Vec<String>) -> Result<(), String> {
    let (root, pass_args) = find_root(&args)?;
    let layout = Layout::new(root);
    let state = layout.load_state().unwrap_or_else(|_| SlotState {
        schema_version: 1,
        active_slot: Slot::A,
        active_generation: 1,
        candidate_slot: None,
        candidate_generation: None,
        phase: "idle".to_string(),
        confirmed: true,
        candidate_boot_attempts: 0,
        last_good_slot: Slot::A,
        last_good_generation: 1,
        last_rollback_reason: None,
        rollback_from_generation: None,
        updated_at_ms: now_ms(),
    });
    let initial_pass = if pass_args.is_empty() {
        vec!["run".to_string()]
    } else {
        pass_args.clone()
    };
    // Bind the control socket before starting the active child: a bind
    // failure must not leave an orphaned runner behind.
    let (tx, rx) = std::sync::mpsc::channel::<Value>();
    spawn_socket_listener(layout.socket_path(), tx, &STOP)?;
    let mut children: Vec<RunningChild> = Vec::new();
    let initial = match spawn_slot(
        &layout,
        state.active_slot,
        state.active_generation,
        "active",
        &initial_pass,
    ) {
        Ok(initial) => initial,
        Err(err) => {
            let _ = std::fs::remove_file(layout.socket_path());
            return Err(err);
        }
    };
    children.push(initial);
    let mut last_confirm: Option<(Slot, u64)> = None;

    while !STOP.load(Ordering::SeqCst) {
        // Control commands (short poll).
        match rx.recv_timeout(Duration::from_millis(120)) {
            Ok(value) => {
                if let Err(err) = handle_control(
                    &layout,
                    &mut children,
                    &value,
                    &pass_args,
                    &mut last_confirm,
                ) {
                    eprintln!("berry-shim control error: {err}");
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
        // Reap children and implement rollback/restart policy.
        for child in children.iter_mut() {
            if child.role == "candidate"
                && !child.promoted
                && child.started.elapsed() > Duration::from_secs(20)
            {
                eprintln!(
                    "berry-shim: candidate slot {} gen {} missed its 20s boot budget; killing for rollback",
                    child.slot.as_str(),
                    child.generation
                );
                let _ = child.child.kill();
            }
        }
        let mut exited = Vec::new();
        let mut index = 0;
        while index < children.len() {
            match children[index].child.try_wait() {
                Ok(Some(status)) => {
                    let child = children.remove(index);
                    exited.push((child, status));
                }
                _ => index += 1,
            }
        }
        for (child, status) in exited {
            let was_confirmed = match layout.load_state() {
                Ok(state) => {
                    state.confirmed
                        && state.active_slot == child.slot
                        && state.active_generation == child.generation
                }
                Err(_) => false,
            };
            let candidate_booting_retry = child.role == "candidate"
                && !child.promoted
                && !was_confirmed
                && layout.load_state().is_ok_and(|state| {
                    state.phase == "candidate_booting"
                        && state.candidate_slot == Some(child.slot)
                        && state.candidate_generation == Some(child.generation)
                        && state.candidate_boot_attempts < 2
                });
            if candidate_booting_retry {
                // Retry a candidate that died during CandidateBooting (before
                // hub cutover) up to 2 boots; once cutover happened or after
                // 2 failed boots, roll back to lastGoodSlot.
                let mut retry = layout.load_state().unwrap_or_else(|_| SlotState {
                    schema_version: 1,
                    active_slot: child.slot.other(),
                    active_generation: child.generation.saturating_sub(1),
                    candidate_slot: None,
                    candidate_generation: None,
                    phase: "candidate_booting".to_string(),
                    confirmed: false,
                    candidate_boot_attempts: 1,
                    last_good_slot: child.slot.other(),
                    last_good_generation: child.generation.saturating_sub(1),
                    last_rollback_reason: None,
                    rollback_from_generation: None,
                    updated_at_ms: now_ms(),
                });
                retry.candidate_boot_attempts += 1;
                retry.updated_at_ms = now_ms();
                let _ = layout.save_state(&retry);
                match spawn_slot(
                    &layout,
                    child.slot,
                    child.generation,
                    "candidate",
                    &initial_pass,
                ) {
                    Ok(respawn) => {
                        eprintln!(
                            "berry-shim: candidate slot {} gen {} exited ({status}); retry {}/2",
                            child.slot.as_str(),
                            child.generation,
                            retry.candidate_boot_attempts
                        );
                        children.push(respawn);
                        continue;
                    }
                    Err(err) => {
                        eprintln!("berry-shim: candidate retry could not start: {err}");
                    }
                }
            }
            let unconfirmed_candidate_gone =
                (child.role == "candidate" && !was_confirmed) || (child.promoted && !was_confirmed);
            if unconfirmed_candidate_gone {
                eprintln!(
                    "berry-shim: {} slot {} gen {} exited before confirmation ({status}); rolling back",
                    if child.promoted {
                        "promoted candidate"
                    } else {
                        "candidate"
                    },
                    child.slot.as_str(),
                    child.generation
                );
                let state = layout.load_state().unwrap_or(SlotState {
                    schema_version: 1,
                    active_slot: child.slot.other(),
                    active_generation: child.generation.saturating_sub(1),
                    candidate_slot: None,
                    candidate_generation: None,
                    phase: "idle".to_string(),
                    confirmed: true,
                    candidate_boot_attempts: 0,
                    last_good_slot: child.slot.other(),
                    last_good_generation: child.generation.saturating_sub(1),
                    last_rollback_reason: None,
                    rollback_from_generation: None,
                    updated_at_ms: now_ms(),
                });
                let good = state.last_good_slot;
                let good_gen = if state.last_good_generation > 0 {
                    state.last_good_generation
                } else {
                    state.active_generation.saturating_sub(1).max(1)
                };
                let rolled_back_from =
                    if state.active_slot != good || state.active_generation != good_gen {
                        state
                            .candidate_generation
                            .or(Some(state.active_generation))
                            .filter(|from| *from > good_gen)
                    } else {
                        None
                    };
                let reason_prefix = if child.promoted {
                    "promoted_candidate_exited_before_confirmation"
                } else {
                    "candidate_exited_before_confirmation"
                };
                let rolled = SlotState {
                    schema_version: 1,
                    active_slot: good,
                    active_generation: good_gen,
                    candidate_slot: None,
                    candidate_generation: None,
                    phase: "idle".to_string(),
                    confirmed: true,
                    candidate_boot_attempts: state.candidate_boot_attempts,
                    last_good_slot: good,
                    last_good_generation: good_gen,
                    last_rollback_reason: Some(format!("{reason_prefix}: {status}")),
                    rollback_from_generation: rolled_back_from,
                    updated_at_ms: now_ms(),
                };
                let _ = layout.switch_current(good);
                let _ = layout.save_state(&rolled);
                // Keep an old active child if still alive; otherwise restart
                // the last-good slot. Never run two active processes of the
                // same slot: adopt the existing child and let it be restarted
                // if it exits later.
                let mut adopted = false;
                for child in children.iter_mut() {
                    if child.slot == good {
                        child.retiring = false;
                        child.promoted = false;
                        child.role = "active";
                        adopted = true;
                    }
                }
                if !adopted {
                    match spawn_slot(&layout, good, good_gen, "active", &initial_pass) {
                        Ok(respawn) => {
                            eprintln!(
                                "berry-shim: restarted slot {} gen {} after candidate rollback",
                                good.as_str(),
                                good_gen
                            );
                            children.push(respawn);
                        }
                        Err(err) => eprintln!(
                            "berry-shim: could not restart slot {}: {err}",
                            good.as_str()
                        ),
                    }
                }
                continue;
            }
            if child.retiring {
                eprintln!(
                    "berry-shim: draining slot {} gen {} exited ({status})",
                    child.slot.as_str(),
                    child.generation
                );
                continue;
            }
            if was_confirmed || child.promoted {
                // The active child went away after confirmation: restart the
                // active slot to keep the machine online.
                let state = layout.load_state().ok();
                let (slot, generation) = state
                    .as_ref()
                    .map(|s| (s.active_slot, s.active_generation))
                    .unwrap_or((child.slot, child.generation));
                eprintln!(
                    "berry-shim: active slot {} gen {} exited ({status}); restarting",
                    slot.as_str(),
                    generation
                );
                if let Ok(restarted) = spawn_slot(&layout, slot, generation, "active", &pass_args) {
                    children.push(restarted);
                }
            }
        }
        // Silence unused warning for last_confirm in builds without debug.
        let _ = last_confirm;
    }
    // Forward termination to children.
    for child in &mut children {
        let _ = child.child.kill();
    }
    for child in &mut children {
        let _ = child.child.wait();
    }
    let _ = std::fs::remove_file(layout.socket_path());
    Ok(())
}

fn handle_control(
    layout: &Layout,
    children: &mut Vec<RunningChild>,
    value: &Value,
    pass_args: &[String],
    last_confirm: &mut Option<(Slot, u64)>,
) -> Result<(), String> {
    let cmd = value.get("cmd").and_then(Value::as_str).unwrap_or("");
    match cmd {
        "stage_ready" => {
            let slot = value
                .get("slot")
                .and_then(Value::as_str)
                .and_then(Slot::parse)
                .ok_or_else(|| "stage_ready needs slot a|b".to_string())?;
            let generation = value
                .get("generation")
                .and_then(Value::as_u64)
                .ok_or_else(|| "stage_ready needs generation".to_string())?;
            if children
                .iter()
                .any(|c| c.slot == slot && c.generation == generation && c.role == "candidate")
            {
                return Ok(());
            }
            let spawned = spawn_slot(layout, slot, generation, "candidate", pass_args)?;
            eprintln!(
                "berry-shim: started candidate slot {} gen {} (pid {})",
                slot.as_str(),
                generation,
                spawned.pid()
            );
            children.push(spawned);
        }
        "promoted" => {
            let slot = value
                .get("slot")
                .and_then(Value::as_str)
                .and_then(Slot::parse)
                .ok_or_else(|| "promoted needs slot a|b".to_string())?;
            let generation = value
                .get("generation")
                .and_then(Value::as_u64)
                .ok_or_else(|| "promoted needs generation".to_string())?;
            for child in children.iter_mut() {
                if child.slot == slot && child.generation == generation {
                    child.promoted = true;
                    child.role = "active";
                } else if !child.retiring {
                    child.retiring = true;
                }
            }
            eprintln!(
                "berry-shim: slot {} gen {} promoted; old generations are draining",
                slot.as_str(),
                generation
            );
        }
        "confirm" => {
            let slot = value
                .get("slot")
                .and_then(Value::as_str)
                .and_then(Slot::parse)
                .ok_or_else(|| "confirm needs slot a|b".to_string())?;
            let generation = value
                .get("generation")
                .and_then(Value::as_u64)
                .ok_or_else(|| "confirm needs generation".to_string())?;
            *last_confirm = Some((slot, generation));
            for child in children.iter_mut() {
                if child.slot == slot && child.generation == generation {
                    child.promoted = true;
                    child.role = "active";
                    child.retiring = false;
                } else {
                    child.retiring = true;
                }
            }
            eprintln!(
                "berry-shim: slot {} gen {} confirmed active",
                slot.as_str(),
                generation
            );
        }
        "status" => {
            eprintln!(
                "berry-shim status: children={} state={:?}",
                children.len(),
                layout.load_state().map(|s| (
                    s.active_slot,
                    s.active_generation,
                    s.confirmed,
                    s.phase
                ))
            );
        }
        other => eprintln!("berry-shim: unknown control cmd `{other}`"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_initial_lays_out_slot_a_and_symlink() {
        let root = std::env::temp_dir().join(format!(
            "berry-shim-test-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let source = root.join("berry-bot.bin");
        std::fs::write(&source, b"bot-v1").unwrap();
        let layout = Layout::new(root.clone());
        let state = layout.install_initial(&source).unwrap();
        assert_eq!(state.active_slot, Slot::A);
        assert_eq!(state.active_generation, 1);
        assert!(state.confirmed);
        assert_eq!(std::fs::read(layout.slot_bin(Slot::A)).unwrap(), b"bot-v1");
        assert_eq!(
            std::fs::read_link(layout.slot_dir(Slot::A).join(CLI_BIN)).unwrap(),
            PathBuf::from(BOT_BIN)
        );
        assert_eq!(
            std::fs::read_link(layout.current_link()).unwrap(),
            PathBuf::from("slots/slot-a")
        );
        let reloaded = layout.load_state().unwrap();
        assert_eq!(reloaded.active_slot, Slot::A);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn slot_parse_and_flip() {
        assert_eq!(Slot::parse(" A "), Some(Slot::A));
        assert_eq!(Slot::parse("b"), Some(Slot::B));
        assert_eq!(Slot::parse("x"), None);
        assert_eq!(Slot::A.other(), Slot::B);
        assert_eq!(Slot::B.other(), Slot::A);
    }

    #[test]
    fn older_slot_state_without_rollback_marker_still_loads() {
        let root = std::env::temp_dir().join(format!(
            "berry-shim-legacy-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let layout = Layout::new(root.clone());
        std::fs::write(
            layout.state_path(),
            r#"{"schemaVersion":1,"activeSlot":"a","activeGeneration":1,"phase":"idle","confirmed":true,"lastGoodSlot":"a","updatedAtMs":1}"#,
        )
        .unwrap();
        let state = layout.load_state().unwrap();
        assert_eq!(state.active_slot, Slot::A);
        assert_eq!(state.rollback_from_generation, None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
