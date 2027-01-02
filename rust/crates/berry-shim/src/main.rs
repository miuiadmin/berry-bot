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

use std::io::{BufRead, BufReader};
#[cfg(unix)]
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

#[cfg(unix)]
extern "C" fn on_signal(_sig: i32) {
    STOP.store(true, Ordering::SeqCst);
}

#[cfg(unix)]
fn install_signal_handlers() {
    // SAFETY: `on_signal` only stores to an atomic and is valid for the
    // process lifetime.
    unsafe {
        libc::signal(libc::SIGTERM, on_signal as *const () as usize);
        libc::signal(libc::SIGINT, on_signal as *const () as usize);
    }
}

#[cfg(windows)]
fn install_signal_handlers() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetConsoleCtrlHandler(
            handler: Option<unsafe extern "system" fn(u32) -> i32>,
            add: i32,
        ) -> i32;
    }
    // SAFETY: stores only to the process-wide STOP flag.
    unsafe extern "system" fn on_ctrl(_ctrl_type: u32) -> i32 {
        STOP.store(true, Ordering::SeqCst);
        1
    }
    // SAFETY: `on_ctrl` is valid for the process lifetime.
    unsafe {
        SetConsoleCtrlHandler(Some(on_ctrl), 1);
    }
}

#[cfg(not(any(unix, windows)))]
fn install_signal_handlers() {}

/// Platform executable file name for a base name (`berry-bot.exe` on Windows).
fn exe_name_for(base: &str, windows: bool) -> String {
    if windows {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

fn exe_name(base: &str) -> String {
    exe_name_for(base, cfg!(windows))
}

/// FNV-1a 64-bit hash, used to derive the Windows named-pipe name (or the
/// short Unix socket path for very long runtime roots). Must stay identical
/// to `berry-runner::platform::fnv1a64` (`2.2-W2-06`).
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Control endpoint: Unix domain socket file, or Windows named pipe
/// `\\.\pipe\berry-shim-<hash>`.
fn shim_endpoint_for(root: &Path, windows: bool) -> PathBuf {
    if windows {
        let hash = fnv1a64(root.as_os_str().to_string_lossy().as_bytes());
        return PathBuf::from(format!(r"\\.\pipe\berry-shim-{hash:016x}"));
    }
    let primary = root.join(SHIM_SOCK_FILE);
    if primary.as_os_str().len() > 90 {
        let hash = fnv1a64(root.as_os_str().to_string_lossy().as_bytes());
        return PathBuf::from(format!("/tmp/berry-shim-{hash:016x}.sock"));
    }
    primary
}

/// Default runtime root from platform environment variables: Windows uses
/// `%LOCALAPPDATA%\Berry\runtime` (fallbacks `%APPDATA%\Berry\runtime`,
/// `%USERPROFILE%\.berry\runtime`); Unix keeps `$HOME/.berry/runtime` with
/// legacy `$HOME/.berry-runner/runtime` fallback.
fn default_root_from_env(env: &dyn Fn(&str) -> Option<String>, windows: bool) -> Option<PathBuf> {
    let nonempty = |name: &str| {
        env(name)
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };
    if windows {
        if let Some(local) = nonempty("LOCALAPPDATA") {
            return Some(PathBuf::from(local).join("Berry").join("runtime"));
        }
        if let Some(roaming) = nonempty("APPDATA") {
            return Some(PathBuf::from(roaming).join("Berry").join("runtime"));
        }
    }
    let home = PathBuf::from(nonempty("HOME").or_else(|| nonempty("USERPROFILE"))?);
    let canonical = home.join(".berry");
    let legacy = home.join(".berry-runner");
    let state_dir = if canonical.exists() || !legacy.exists() {
        canonical
    } else {
        legacy
    };
    Some(state_dir.join("runtime"))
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
        self.slot_dir(slot).join(exe_name(BOT_BIN))
    }
    fn legacy_slot_bin(&self, slot: Slot) -> PathBuf {
        self.slot_dir(slot).join(exe_name(LEGACY_RUNNER_BIN))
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
        // macOS (104) and Linux (108) sockaddr_un path limits: a long runtime
        // root falls back to a short stable hash under /tmp. On Windows this
        // is a named pipe `\\.\pipe\berry-shim-<hash>` (`2.2-W2-06`).
        shim_endpoint_for(&self.root, cfg!(windows))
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
        let tmp = self
            .root
            .join(format!(".current.tmp-{}-{}", std::process::id(), now_ms()));
        #[cfg(unix)]
        {
            let target = PathBuf::from(SLOTS_DIR).join(format!("slot-{}", slot.as_str()));
            let _ = std::fs::remove_file(&tmp);
            std::os::unix::fs::symlink(&target, &tmp).map_err(|err| format!("symlink: {err}"))?;
            std::fs::rename(&tmp, self.current_link())
                .map_err(|err| format!("rename current link: {err}"))?;
        }
        #[cfg(not(unix))]
        {
            // Windows: atomically replace a pointer file (`slots/slot-a`)
            // instead of a symlink; a directory junction may point at the
            // same target for external PATH tooling.
            let _ = tmp;
            let link = self.current_link();
            let payload = current_pointer_payload(slot);
            let tmp_path =
                self.root
                    .join(format!(".current.tmp-{}-{}", std::process::id(), now_ms()));
            let _ = std::fs::remove_file(&tmp_path);
            std::fs::write(&tmp_path, payload)
                .map_err(|err| format!("write current pointer: {err}"))?;
            if link.is_file() {
                let _ = std::fs::remove_file(&link);
            }
            std::fs::rename(&tmp_path, &link)
                .map_err(|err| format!("rename current pointer: {err}"))?;
        }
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
        link_cli_alias(&slot_dir, cfg!(windows))?;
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
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

/// Payload of the Windows `current` pointer file.
#[allow(dead_code)]
fn current_pointer_payload(slot: Slot) -> String {
    format!("slots/slot-{}\n", slot.as_str())
}

/// Create the slot CLI alias: relative symlink on Unix, hard link (falling
/// back to a copy) for `berry.exe` on Windows.
fn link_cli_alias(slot_dir: &Path, windows: bool) -> Result<(), String> {
    let target_name = exe_name_for(BOT_BIN, windows);
    let link_name = exe_name_for(CLI_BIN, windows);
    let target = slot_dir.join(&target_name);
    let link = slot_dir.join(&link_name);
    let _ = std::fs::remove_file(&link);
    if windows {
        if std::fs::hard_link(&target, &link).is_ok() {
            return Ok(());
        }
        return std::fs::copy(&target, &link)
            .map(|_| ())
            .map_err(|err| format!("copy {} -> {}: {err}", target.display(), link.display()));
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&target_name, &link)
            .map_err(|err| format!("symlink {} -> {target_name}: {err}", link.display()))
    }
    #[cfg(not(unix))]
    {
        let _ = (target, link);
        Err("Unix symlink alias requested on a non-Unix host".to_string())
    }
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

/// A tiny queue of control messages read from the shim control endpoint.
fn spawn_socket_listener(
    socket_path: PathBuf,
    tx: std::sync::mpsc::Sender<Value>,
    stop: &'static AtomicBool,
) -> Result<(), String> {
    #[cfg(unix)]
    {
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
    #[cfg(windows)]
    {
        // Windows named pipe `\\.\pipe\berry-shim-<hash>`.
        std::thread::spawn(move || {
            win_pipe::serve(&socket_path, stop, tx);
        });
        Ok(())
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (socket_path, tx, stop);
        Err("no shim control channel implementation for this platform".to_string())
    }
}

#[cfg(unix)]
fn handle_client(stream: UnixStream, tx: &std::sync::mpsc::Sender<Value>) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    handle_stream(stream, tx);
}

/// One JSON-line request/response exchange over a Unix socket or Windows
/// named pipe handle.
fn handle_stream<S: std::io::Read + std::io::Write>(
    mut stream: S,
    tx: &std::sync::mpsc::Sender<Value>,
) {
    let mut line = String::new();
    {
        let mut reader = BufReader::new(&mut stream);
        if reader.read_line(&mut line).is_err() {
            return;
        }
    }
    let Ok(value) = serde_json::from_str::<Value>(line.trim()) else {
        return;
    };
    let reply = match tx.send(value) {
        Ok(()) => serde_json::json!({"ok": true}),
        Err(_) => serde_json::json!({"ok": false, "error": "shim stopping"}),
    };
    let _ = stream.write_all(format!("{}\n", reply).as_bytes());
    let _ = stream.flush();
}

#[cfg(windows)]
mod win_pipe {
    use std::ffi::c_void;
    use std::fs::File;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{FromRawHandle, RawHandle};
    use std::path::Path;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};

    use serde_json::Value;

    type Handle = *mut c_void;
    const INVALID_HANDLE_VALUE: Handle = usize::MAX as Handle;
    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const PIPE_UNLIMITED_INSTANCES: u32 = 255;
    const ERROR_PIPE_CONNECTED: u32 = 535;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateNamedPipeW(
            pipe_name: *const u16,
            open_mode: u32,
            pipe_mode: u32,
            max_instances: u32,
            out_buffer_size: u32,
            in_buffer_size: u32,
            default_timeout: u32,
            security_attributes: *mut c_void,
        ) -> Handle;
        fn ConnectNamedPipe(handle: Handle, overlapped: *mut c_void) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn GetLastError() -> u32;
    }

    /// Serve JSON-line shim commands on a Windows named pipe, one client at a
    /// time (same contract as the Unix socket).
    pub fn serve(pipe_path: &Path, stop: &'static AtomicBool, tx: std::sync::mpsc::Sender<Value>) {
        let name: Vec<u16> = pipe_path.as_os_str().encode_wide().chain(Some(0)).collect();
        while !stop.load(Ordering::SeqCst) {
            // SAFETY: `name` is a NUL-terminated UTF-16 string that outlives
            // the call; null security attributes selects the default DACL.
            let handle = unsafe {
                CreateNamedPipeW(
                    name.as_ptr(),
                    PIPE_ACCESS_DUPLEX,
                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                    PIPE_UNLIMITED_INSTANCES,
                    4096,
                    4096,
                    0,
                    ptr::null_mut(),
                )
            };
            if handle == INVALID_HANDLE_VALUE {
                break;
            }
            // SAFETY: blocking ConnectNamedPipe on a valid handle; a client
            // that connected between create and connect yields
            // ERROR_PIPE_CONNECTED.
            let connected = unsafe { ConnectNamedPipe(handle, ptr::null_mut()) } != 0
                || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
            if connected {
                // SAFETY: `File` takes ownership of the pipe handle and closes
                // it when dropped after the request/response exchange.
                let file = unsafe { File::from_raw_handle(handle as RawHandle) };
                super::handle_stream(file, &tx);
            } else {
                // SAFETY: closing the handle created above on failed connect.
                unsafe {
                    CloseHandle(handle);
                }
            }
        }
    }
}

fn cleanup_control_endpoint(path: &Path) {
    #[cfg(unix)]
    {
        let _ = std::fs::remove_file(path);
    }
    #[cfg(not(unix))]
    {
        // Named pipes disappear when their last handle closes.
        let _ = path;
    }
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
        root = default_root_from_env(&|name| std::env::var(name).ok(), cfg!(windows));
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
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NEW_PROCESS_GROUP isolates the slot child from the shim's
        // console group (Job Object child-tree tracking is the follow-up
        // Windows runtime item in `2.2-W2-06`).
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(CREATE_NEW_PROCESS_GROUP);
    }
    let child = command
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
    install_signal_handlers();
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
            cleanup_control_endpoint(&layout.socket_path());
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
    cleanup_control_endpoint(&layout.socket_path());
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
        #[cfg(unix)]
        {
            assert_eq!(
                std::fs::read_link(layout.slot_dir(Slot::A).join(CLI_BIN)).unwrap(),
                PathBuf::from(BOT_BIN)
            );
            assert_eq!(
                std::fs::read_link(layout.current_link()).unwrap(),
                PathBuf::from("slots/slot-a")
            );
        }
        #[cfg(not(unix))]
        {
            let cli = layout.slot_dir(Slot::A).join(exe_name(CLI_BIN));
            assert_eq!(std::fs::read(cli).unwrap(), b"bot-v1");
            assert_eq!(
                std::fs::read_to_string(layout.current_link()).unwrap(),
                "slots/slot-a\n"
            );
        }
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

    #[test]
    fn windows_naming_endpoint_and_env_defaults() {
        assert_eq!(exe_name_for(BOT_BIN, true), "berry-bot.exe");
        assert_eq!(exe_name_for(CLI_BIN, true), "berry.exe");
        assert_eq!(exe_name_for(BOT_BIN, false), "berry-bot");
        let root = PathBuf::from(r"C:\Users\u\AppData\Local\Berry\runtime");
        let endpoint = shim_endpoint_for(&root, true);
        let text = endpoint.to_string_lossy();
        assert!(text.starts_with(r"\\.\pipe\berry-shim-"), "{text}");
        assert_eq!(current_pointer_payload(Slot::B), "slots/slot-b\n");
        let env = |pairs: &[(&str, &str)]| {
            let map: std::collections::HashMap<String, String> = pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            move |name: &str| map.get(name).cloned()
        };
        let local = env(&[("LOCALAPPDATA", r"C:\Users\u\AppData\Local")]);
        assert_eq!(
            default_root_from_env(&local, true).unwrap(),
            PathBuf::from(r"C:\Users\u\AppData\Local")
                .join("Berry")
                .join("runtime")
        );
        let roaming = env(&[("APPDATA", r"C:\Users\u\AppData\Roaming")]);
        assert_eq!(
            default_root_from_env(&roaming, true).unwrap(),
            PathBuf::from(r"C:\Users\u\AppData\Roaming")
                .join("Berry")
                .join("runtime")
        );
        let dir = std::env::temp_dir().join(format!(
            "berry-shim-root-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let home_env = env(&[("HOME", dir.to_str().unwrap())]);
        assert_eq!(
            default_root_from_env(&home_env, false).unwrap(),
            dir.join(".berry").join("runtime")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn link_cli_alias_hardlinks_exe_names_for_windows_layout() {
        let dir = std::env::temp_dir().join(format!(
            "berry-shim-alias-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("berry-bot.exe"), b"bot").unwrap();
        link_cli_alias(&dir, true).unwrap();
        assert_eq!(std::fs::read(dir.join("berry.exe")).unwrap(), b"bot");
        std::fs::write(dir.join("berry-bot"), b"bot-unix").unwrap();
        link_cli_alias(&dir, false).unwrap();
        #[cfg(unix)]
        assert_eq!(
            std::fs::read_link(dir.join("berry")).unwrap(),
            PathBuf::from("berry-bot")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
