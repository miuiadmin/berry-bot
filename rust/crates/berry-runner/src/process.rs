//! H-16 child-process tracking and orphan reaping.
//!
//! Every agent child process spawned by an adapter is recorded under
//! `<state_dir>/children/<pid>.json` (`0600`) together with the owning runner
//! pid, session/turn ids and the process start marker (`ps -o lstart=`). The
//! record is removed when the child exits normally. On runner startup
//! [`reap_orphans`] removes records whose pid is dead, refuses to touch a pid
//! whose start marker changed (pid reuse), and terminates still-running agent
//! children left behind by a runner process that is gone (`SIGTERM`, then
//! `SIGKILL` after a short grace). Set `BERRY_RUNNER_REAP_ORPHAN_CHILDREN=0`
//! to disable terminating live orphans (dead records are still cleaned).
//!
//! Windows (`2.2-W2-06`): every spawned child is assigned to a Job Object with
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so [`kill_process_group`] /
//! [`kill_child_tree`] terminate the whole descendant tree via
//! `TerminateJobObject`. Liveness uses `OpenProcess`/`GetExitCodeProcess` and
//! the start marker is the creation FILETIME (`win-<100ns>`).

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::state::{atomic_write_json, now_ms};

pub const CHILDREN_DIR: &str = "children";
/// Set to `0`/`false` to disable killing live orphan children on startup.
pub const REAP_ENV: &str = "BERRY_RUNNER_REAP_ORPHAN_CHILDREN";

#[cfg(windows)]
mod win_jobs {
    use std::collections::HashMap;
    use std::ffi::c_void;
    use std::sync::{Mutex, OnceLock};

    use crate::win_api;

    fn jobs() -> &'static Mutex<HashMap<u32, win_api::JobHandle>> {
        static JOBS: OnceLock<Mutex<HashMap<u32, win_api::JobHandle>>> = OnceLock::new();
        JOBS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// Assign a freshly spawned child to its own kill-on-close Job Object.
    pub(super) fn register(pid: u32, process_handle: *mut c_void) {
        if pid == 0 || process_handle.is_null() {
            return;
        }
        let Some(job) = win_api::create_kill_on_close_job() else {
            tracing::warn!(pid, "failed to create Job Object for child");
            return;
        };
        if !win_api::assign_process_to_job(&job, process_handle) {
            tracing::warn!(pid, "failed to assign child to Job Object");
            return;
        }
        if let Ok(mut map) = jobs().lock() {
            let _ = map.insert(pid, job);
        }
    }

    /// Terminate the child's whole Job Object (or just the pid when no job
    /// was registered, e.g. an orphan recorded by an older build).
    pub(super) fn terminate(pid: u32) {
        if pid == 0 {
            return;
        }
        let job = jobs().lock().ok().and_then(|mut map| map.remove(&pid));
        match job {
            Some(job) => {
                if !win_api::terminate_job(&job) {
                    win_api::terminate_pid(pid);
                }
                // Dropping closes the handle; KILL_ON_JOB_CLOSE covers any
                // process that raced into the job around termination.
            }
            None => {
                win_api::terminate_pid(pid);
            }
        }
    }

    /// Release the job handle after the child has exited or been reaped.
    pub(super) fn release(pid: u32) {
        if let Some(job) = jobs().lock().ok().and_then(|mut map| map.remove(&pid)) {
            drop(job);
        }
    }
}

/// Spawn a child command in its own process group (`process_group(0)` on Unix)
/// with 5x20ms backoff retry on transient Linux `ETXTBSY` (`ExecutableFileBusy`).
///
/// Placing every agent adapter child in its own process group lets
/// [`kill_process_group`] / [`kill_child_tree`] terminate the entire descendant
/// tree (`bash`, `node`, `cargo`, MCP servers, sub-workflows) with zero
/// surviving orphans (Berry 2.1 `2.1-W1-04`).
pub async fn spawn_in_process_group(
    cmd: &mut tokio::process::Command,
) -> std::io::Result<tokio::process::Child> {
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(windows)]
    {
        // CREATE_NEW_PROCESS_GROUP isolates console signals; the Job Object
        // covers the whole descendant tree on cancel.
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
    }
    let mut res = cmd.spawn();
    for _ in 0..5 {
        match &res {
            Err(err) if err.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                tokio::time::sleep(Duration::from_millis(20)).await;
                res = cmd.spawn();
            }
            _ => break,
        }
    }
    #[cfg(windows)]
    if let Ok(child) = &res
        && let (Some(pid), Some(handle)) = (child.id(), child.raw_handle())
    {
        win_jobs::register(pid, handle);
    }
    res
}

/// Send `SIGKILL` to the entire process group led by `pid` (`kill(-pid, SIGKILL)`
/// on Unix). Safe no-op when `pid` is `None` or `0`.
pub fn kill_process_group(pid: Option<u32>) {
    let Some(pid) = pid.filter(|p| *p > 0) else {
        return;
    };
    #[cfg(unix)]
    {
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        // SAFETY: sending SIGKILL (9) to `-pgid` only targets the isolated
        // child process group created via `process_group(0)`.
        unsafe {
            kill(-(pid as i32), 9);
        }
    }
    #[cfg(windows)]
    {
        win_jobs::terminate(pid);
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
    }
}

/// Terminate an agent child and its entire process group, then reap it (bounded
/// wait so a wedged kernel handle never hangs cancellation).
pub async fn kill_child_tree(child: &mut tokio::process::Child) {
    let pid = child.id();
    kill_process_group(pid);
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
    #[cfg(windows)]
    if let Some(pid) = pid {
        win_jobs::release(pid);
    }
}

/// Persisted record of one spawned agent child.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChildRecord {
    pub pid: u32,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// Runner process that spawned the child.
    pub runner_pid: u32,
    #[serde(default)]
    pub started_at: i64,
    /// `ps -o lstart=` start marker; guards against pid reuse.
    #[serde(default)]
    pub start_marker: Option<String>,
    /// A/B slot that owned the runner when the child was spawned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_slot: Option<String>,
    /// A/B generation that owned the child (a draining generation's live
    /// children are never reaped by a newer generation).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_generation: Option<u64>,
}

/// `kill(pid, 0)` liveness probe (Unix). Returns `false` for pid 0.
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        // SAFETY: `kill(pid, 0)` performs only a permission/existence check.
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        let rc = unsafe { kill(pid as i32, 0) };
        if rc == 0 {
            return true;
        }
        // EPERM (1) means the process exists but is owned by someone else.
        std::io::Error::last_os_error().raw_os_error() == Some(1)
    }
    #[cfg(windows)]
    {
        crate::win_api::pid_alive(pid)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        false
    }
}

/// Send a signal to `pid` (Unix).
#[cfg(unix)]
fn signal_pid(pid: u32, sig: i32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: plain `kill(2)` invocation; errors are ignored by caller.
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe { kill(pid as i32, sig) == 0 }
}

/// Process start marker from `ps -o lstart= -p <pid>` (None when unavailable).
#[cfg(not(windows))]
pub fn process_start_marker(pid: u32) -> Option<String> {
    let output = std::process::Command::new("ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

/// Process start marker from the creation FILETIME on Windows.
#[cfg(windows)]
pub fn process_start_marker(pid: u32) -> Option<String> {
    crate::win_api::process_start_marker(pid)
}

/// Records spawned agent children under `<state_dir>/children/`.
#[derive(Debug)]
pub struct ProcessTracker {
    dir: PathBuf,
}

impl ProcessTracker {
    pub fn new(state_dir: &Path) -> Self {
        Self {
            dir: state_dir.join(CHILDREN_DIR),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn record_path(&self, pid: u32) -> PathBuf {
        self.dir.join(format!("{pid}.json"))
    }

    /// Record a spawned child. Returns the record on success.
    pub fn track(
        &self,
        pid: u32,
        session_id: &str,
        agent: &str,
        turn_id: &str,
    ) -> Option<ChildRecord> {
        if pid == 0 {
            return None;
        }
        let record = ChildRecord {
            pid,
            session_id: Some(session_id.to_string()),
            agent: Some(agent.to_string()),
            turn_id: Some(turn_id.to_string()),
            runner_pid: std::process::id(),
            started_at: now_ms(),
            start_marker: process_start_marker(pid),
            owner_slot: crate::ab::current_slot().map(|slot| slot.as_str().to_string()),
            owner_generation: crate::ab::current_generation(),
        };
        let path = self.record_path(pid);
        match atomic_write_json(&path, &record) {
            Ok(()) => Some(record),
            Err(err) => {
                tracing::debug!(path = %path.display(), error = %err, "failed to persist child record");
                None
            }
        }
    }

    /// Remove the record for a child that has exited.
    pub fn untrack(&self, pid: u32) {
        let _ = std::fs::remove_file(self.record_path(pid));
        #[cfg(windows)]
        win_jobs::release(pid);
    }

    /// All readable child records.
    pub fn records(&self) -> Vec<ChildRecord> {
        let mut out = Vec::new();
        let Ok(entries) = std::fs::read_dir(&self.dir) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&path)
                && let Ok(record) = serde_json::from_str::<ChildRecord>(&raw)
            {
                out.push(record);
            }
        }
        out.sort_by_key(|r| r.pid);
        out
    }
}

/// Result of a startup orphan sweep.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ReapReport {
    /// Records for dead children removed.
    pub dead_removed: usize,
    /// Records for reused pids / corrupt records removed.
    pub stale_removed: usize,
    /// Live orphan children terminated.
    pub children_terminated: usize,
}

/// The OS process primitives [`reap_orphans_with`] relies on. Injected in
/// tests so the orphan policy (including Windows creation-time markers and
/// dead-runner cleanup) is verified on every host.
trait ProcessBackend {
    fn pid_alive(&self, pid: u32) -> bool;
    fn start_marker(&self, pid: u32) -> Option<String>;
    fn terminate(&self, pid: u32);
    fn self_pid(&self) -> u32;
}

struct SystemProcesses;

impl ProcessBackend for SystemProcesses {
    fn pid_alive(&self, pid: u32) -> bool {
        pid_alive(pid)
    }

    fn start_marker(&self, pid: u32) -> Option<String> {
        process_start_marker(pid)
    }

    fn terminate(&self, pid: u32) {
        terminate_child(pid);
    }

    fn self_pid(&self) -> u32 {
        std::process::id()
    }
}

/// Startup orphan cleanup for `<state_dir>/children/`.
///
/// - dead pid → remove record;
/// - alive pid whose start marker changed → pid reuse, remove record only;
/// - alive pid owned by a dead runner (and marker matches) → terminate child
///   (`SIGTERM`, then `SIGKILL` after a short grace) and remove record.
pub fn reap_orphans(state_dir: &Path) -> ReapReport {
    reap_orphans_with(state_dir, &SystemProcesses)
}

fn reap_orphans_with(state_dir: &Path, ops: &dyn ProcessBackend) -> ReapReport {
    let mut report = ReapReport::default();
    let dir = state_dir.join(CHILDREN_DIR);
    let kill_enabled = std::env::var(REAP_ENV)
        .ok()
        .map(|v| {
            let v = v.trim().to_ascii_lowercase();
            !(v == "0" || v == "false" || v == "off")
        })
        .unwrap_or(true);
    let self_pid = ops.self_pid();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return report;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            if path.to_string_lossy().contains(".tmp-") {
                let _ = std::fs::remove_file(&path);
            }
            continue;
        }
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(_) => {
                let _ = std::fs::remove_file(&path);
                report.stale_removed += 1;
                continue;
            }
        };
        let record: ChildRecord = match serde_json::from_str(&raw) {
            Ok(record) => record,
            Err(_) => {
                let _ = std::fs::remove_file(&path);
                report.stale_removed += 1;
                continue;
            }
        };
        if !ops.pid_alive(record.pid) {
            let _ = std::fs::remove_file(&path);
            report.dead_removed += 1;
            continue;
        }
        // Verify the pid still refers to the process we spawned.
        if let (Some(expected), Some(actual)) =
            (record.start_marker.as_deref(), ops.start_marker(record.pid))
            && expected.trim() != actual.trim()
        {
            tracing::warn!(
                pid = record.pid,
                "child record pid was reused by another process; removing stale record"
            );
            let _ = std::fs::remove_file(&path);
            report.stale_removed += 1;
            continue;
        }
        // Live child: only reap when its owning runner is gone and we are the
        // process actually starting up.
        let owner_alive = record.runner_pid == self_pid || ops.pid_alive(record.runner_pid);
        if owner_alive {
            continue;
        }
        if kill_enabled && record.start_marker.is_some() {
            tracing::warn!(
                pid = record.pid,
                session_id = ?record.session_id,
                agent = ?record.agent,
                "terminating orphaned agent child left by a dead runner"
            );
            ops.terminate(record.pid);
            report.children_terminated += 1;
        }
        let _ = std::fs::remove_file(&path);
        report.stale_removed += 1;
    }
    report
}

/// Terminate a child: `SIGTERM`, wait up to ~500ms, then `SIGKILL`.
fn terminate_child(pid: u32) {
    #[cfg(unix)]
    {
        signal_pid(pid, 15);
        let deadline = std::time::Instant::now() + Duration::from_millis(500);
        while std::time::Instant::now() < deadline {
            if !pid_alive(pid) {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if pid_alive(pid) {
            signal_pid(pid, 9);
            let deadline = std::time::Instant::now() + Duration::from_millis(200);
            while std::time::Instant::now() < deadline && pid_alive(pid) {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
    #[cfg(windows)]
    {
        // Try the child's Job Object first (whole descendant tree), then the
        // single pid, then wait briefly for the handle to settle.
        win_jobs::terminate(pid);
        let deadline = std::time::Instant::now() + Duration::from_millis(500);
        while std::time::Instant::now() < deadline && crate::win_api::pid_alive(pid) {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
    }
}

/// Stable short hash helper (used by tests / diagnostics).
pub fn short_hash(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(&digest[..4])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-process-{tag}-{}-{nanos:x}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn spawn_sleeper() -> std::process::Child {
        std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep")
    }

    #[test]
    fn pid_alive_detects_current_process_and_rejects_zero() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0));
    }

    #[test]
    fn track_untrack_roundtrip() {
        let dir = temp_dir("track");
        let tracker = ProcessTracker::new(&dir);
        let rec = tracker
            .track(std::process::id(), "sess-1", "claude", "turn_1")
            .expect("tracked");
        assert_eq!(rec.pid, std::process::id());
        assert_eq!(rec.runner_pid, std::process::id());
        assert_eq!(rec.session_id.as_deref(), Some("sess-1"));
        let records = tracker.records();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].pid, std::process::id());
        tracker.untrack(std::process::id());
        assert!(tracker.records().is_empty());
        assert!(tracker.track(0, "s", "a", "t").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn reap_removes_dead_child_records() {
        let dir = temp_dir("dead");
        let tracker = ProcessTracker::new(&dir);
        let mut child = spawn_sleeper();
        let pid = child.id();
        // Record the child then let it exit.
        tracker
            .track(pid, "sess-dead", "mock", "turn_1")
            .expect("track");
        let _ = child.wait();
        let report = reap_orphans(&dir);
        assert_eq!(report.dead_removed, 1, "{report:?}");
        assert!(tracker.records().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn reap_terminates_live_orphan_from_dead_runner() {
        let dir = temp_dir("orphan");
        let tracker = ProcessTracker::new(&dir);
        let mut child = spawn_sleeper();
        let pid = child.id();
        let record = ChildRecord {
            pid,
            session_id: Some("sess-orphan".into()),
            agent: Some("mock".into()),
            turn_id: Some("turn_1".into()),
            // A pid that is guaranteed dead (we reaped it above).
            runner_pid: 1_000_000_000,
            started_at: now_ms(),
            start_marker: process_start_marker(pid),
            owner_slot: None,
            owner_generation: None,
        };
        atomic_write_json(&tracker.record_path(pid), &record).unwrap();
        let report = reap_orphans(&dir);
        assert_eq!(report.children_terminated, 1, "{report:?}");
        assert!(tracker.records().is_empty());
        let status = child.wait().expect("reaped child exits");
        assert!(
            !status.success(),
            "terminated child should not report success"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn reap_leaves_children_of_live_runners_alone() {
        let dir = temp_dir("live");
        let tracker = ProcessTracker::new(&dir);
        let mut child = spawn_sleeper();
        let pid = child.id();
        tracker
            .track(pid, "sess-live", "mock", "turn_1")
            .expect("track");
        let report = reap_orphans(&dir);
        assert_eq!(report, ReapReport::default());
        assert_eq!(tracker.records().len(), 1);
        let _ = child.kill();
        let _ = child.wait();
        tracker.untrack(pid);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// §9.4 contract 2: a child recorded under another live generation's
    /// runner process (the draining slot A while B boots) is left alone; once
    /// that owner process is really gone the same sweep kills it as an orphan.
    #[cfg(unix)]
    #[test]
    fn reap_spares_child_of_live_draining_owner_then_reaps_after_owner_dies() {
        let dir = temp_dir("draining-owner");
        let tracker = ProcessTracker::new(&dir);
        let mut owner = spawn_sleeper();
        let mut child = spawn_sleeper();
        let child_pid = child.id();
        let record = ChildRecord {
            pid: child_pid,
            session_id: Some("sess-draining".into()),
            agent: Some("mock".into()),
            turn_id: Some("turn_a".into()),
            runner_pid: owner.id(),
            started_at: now_ms(),
            start_marker: process_start_marker(child_pid),
            owner_slot: Some("a".into()),
            owner_generation: Some(1),
        };
        atomic_write_json(&tracker.record_path(child_pid), &record).unwrap();

        let report = reap_orphans(&dir);
        assert_eq!(
            report,
            ReapReport::default(),
            "live draining owner's child must not be reaped"
        );
        assert_eq!(tracker.records().len(), 1);

        let _ = owner.kill();
        let _ = owner.wait();
        let report = reap_orphans(&dir);
        assert_eq!(report.children_terminated, 1, "{report:?}");
        assert!(tracker.records().is_empty());
        let status = child.wait().expect("reaped child exits");
        assert!(
            !status.success(),
            "terminated orphan should not report success"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reap_removes_corrupt_and_mismatched_marker_records() {
        let dir = temp_dir("corrupt");
        let children = dir.join(CHILDREN_DIR);
        std::fs::create_dir_all(&children).unwrap();
        std::fs::write(children.join("12345.json"), "{bad").unwrap();
        let record = ChildRecord {
            pid: std::process::id(),
            session_id: None,
            agent: None,
            turn_id: None,
            runner_pid: 1_000_000_000,
            started_at: now_ms(),
            start_marker: Some("Thu Jan  1 00:00:00 1970".into()),
            owner_slot: None,
            owner_generation: None,
        };
        atomic_write_json(
            &children.join(format!("{}.json", std::process::id())),
            &record,
        )
        .unwrap();
        let report = reap_orphans(&dir);
        assert_eq!(report.dead_removed, 0);
        assert_eq!(report.stale_removed, 2, "{report:?}");
        assert_eq!(report.children_terminated, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn kill_child_tree_terminates_grandchild_in_process_group() {
        use tokio::io::AsyncBufReadExt;
        let mut cmd = tokio::process::Command::new("/bin/sh");
        cmd.arg("-c")
            .arg("sleep 30 & echo $!; wait")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
        let mut child = spawn_in_process_group(&mut cmd).await.unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        let grandchild_pid: u32 = lines
            .next_line()
            .await
            .unwrap()
            .expect("grandchild pid line")
            .trim()
            .parse()
            .expect("numeric pid");
        assert!(pid_alive(grandchild_pid), "grandchild must start alive");
        kill_child_tree(&mut child).await;
        // Give the OS a brief moment to reap the killed grandchild.
        for _ in 0..20 {
            if !pid_alive(grandchild_pid) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            !pid_alive(grandchild_pid),
            "kill_child_tree must terminate grandchild {grandchild_pid} in the same process group"
        );
    }

    struct FakeBackend {
        alive: HashSet<u32>,
        markers: HashMap<u32, &'static str>,
        terminated: Mutex<Vec<u32>>,
    }

    impl ProcessBackend for FakeBackend {
        fn pid_alive(&self, pid: u32) -> bool {
            self.alive.contains(&pid)
        }
        fn start_marker(&self, pid: u32) -> Option<String> {
            self.markers.get(&pid).map(|marker| (*marker).to_string())
        }
        fn terminate(&self, pid: u32) {
            self.terminated.lock().unwrap().push(pid);
        }
        fn self_pid(&self) -> u32 {
            500
        }
    }

    fn record(pid: u32, runner_pid: u32, marker: &str) -> ChildRecord {
        ChildRecord {
            pid,
            session_id: Some("sess-fake".into()),
            agent: Some("mock".into()),
            turn_id: Some("turn".into()),
            runner_pid,
            started_at: now_ms(),
            start_marker: Some(marker.into()),
            owner_slot: None,
            owner_generation: None,
        }
    }

    #[test]
    fn reap_policy_with_fake_backend_handles_windows_markers_and_dead_runners() {
        let dir = temp_dir("fake-backend");
        let children = dir.join(CHILDREN_DIR);
        std::fs::create_dir_all(&children).unwrap();
        atomic_write_json(&children.join("101.json"), &record(101, 900, "win-101")).unwrap();
        atomic_write_json(&children.join("102.json"), &record(102, 900, "win-102")).unwrap();
        atomic_write_json(&children.join("103.json"), &record(103, 500, "win-103")).unwrap();
        atomic_write_json(&children.join("104.json"), &record(104, 900, "win-104")).unwrap();
        let backend = FakeBackend {
            alive: HashSet::from([101, 102, 103]),
            markers: HashMap::from([(101, "win-101"), (102, "win-reused"), (103, "win-103")]),
            terminated: Mutex::new(Vec::new()),
        };

        let report = reap_orphans_with(&dir, &backend);
        assert_eq!(report.children_terminated, 1, "{report:?}");
        assert_eq!(report.stale_removed, 2, "{report:?}");
        assert_eq!(report.dead_removed, 1, "{report:?}");
        assert_eq!(*backend.terminated.lock().unwrap(), vec![101]);
        assert!(!children.join("101.json").exists());
        assert!(!children.join("102.json").exists());
        assert!(children.join("103.json").exists(), "live owner child kept");
        assert!(!children.join("104.json").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
