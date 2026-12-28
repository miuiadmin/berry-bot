//! H-09 offline event spool and the spool-aware outbound [`Outbox`].
//!
//! While a runner turn is running and the hub WebSocket drops, events produced
//! by the cancelled turn (and any other late events) must not be lost. Every
//! outbound `runner.event` is appended to `<spool_dir>/events.jsonl` first
//! (bounded by `BERRY_RUNNER_SPOOL_MAX_EVENTS` / `BERRY_RUNNER_SPOOL_MAX_BYTES`;
//! streaming deltas are evicted first, durable events last), then sent live as a `runner.event`
//! notification. A live event is removed from the spool only after the frame
//! was written to the WebSocket socket (`Outbox::confirm_frame`). On reconnect,
//! after `runner.hello` is accepted, pending spool entries are replayed in
//! batches of at most 256 (`RUNNER_EVENT_MAX_BATCH`) as `runner.event`
//! **requests**; the hub's response (`{accepted, duplicates}` or an error)
//! acknowledges the batch and those events are removed from the spool. The hub
//! dedupes on `(session_id, event_id)`, so an event that was written just
//! before a crash is simply re-sent and deduplicated.
//!
//! Corruption tolerance: unparseable lines are skipped (and logged) on load;
//! duplicate event ids collapse to one entry.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use berry_protocol::protocol::methods;
use berry_protocol::{AnyFrame, BerryEvent, BerryEventPayload, RpcNotification, RunnerEventBatch};
use serde_json::json;
use tokio::sync::mpsc;

use crate::util::lock_or_recover;

/// Override the spool directory (`<state_dir>/spool` otherwise).
pub const SPOOL_DIR_ENV: &str = "BERRY_RUNNER_SPOOL_DIR";
/// Maximum number of events kept in the spool (default 50000; the byte cap
/// still bounds the file and memory).
pub const SPOOL_MAX_EVENTS_ENV: &str = "BERRY_RUNNER_SPOOL_MAX_EVENTS";
/// Maximum approximate bytes kept in the spool (default 64 MiB).
pub const SPOOL_MAX_BYTES_ENV: &str = "BERRY_RUNNER_SPOOL_MAX_BYTES";
pub const DEFAULT_SPOOL_MAX_EVENTS: usize = 50_000;
pub const DEFAULT_SPOOL_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Max events per replayed `runner.event` batch (protocol M-11 limit).
pub const SPOOL_MAX_BATCH: usize = 256;
pub const SPOOL_FILE_NAME: &str = "events.jsonl";

/// Resolve the spool directory: CLI > env > `<state_dir>/spool` > disabled.
pub fn resolve_spool_dir(cli: Option<&Path>, state_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = cli
        && !dir.as_os_str().is_empty()
    {
        return Some(dir.to_path_buf());
    }
    if let Some(raw) = std::env::var(SPOOL_DIR_ENV).ok()
        && !raw.trim().is_empty()
    {
        return Some(PathBuf::from(raw.trim()));
    }
    state_dir.map(|d| d.join("spool"))
}

pub fn resolve_spool_max_events(raw: Option<&str>) -> usize {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_SPOOL_MAX_EVENTS)
}

pub fn resolve_spool_max_bytes(raw: Option<&str>) -> usize {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<usize>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_SPOOL_MAX_BYTES)
}

struct SpoolInner {
    entries: VecDeque<BerryEvent>,
    ids: HashSet<String>,
    approx_bytes: usize,
    dropped: u64,
    dirty: bool,
    file: PathBuf,
    dir: PathBuf,
    max_events: usize,
    max_bytes: usize,
}

impl SpoolInner {
    fn drop_oldest_until_within_limits(&mut self) {
        while self.entries.len() > self.max_events
            || (self.approx_bytes > self.max_bytes && !self.entries.is_empty())
        {
            // A streaming delta is reconstructible from the settled text;
            // settled messages, tool records, turn boundaries and the rest
            // are not. Evict the oldest delta first, and only touch other
            // events when no delta is left.
            let index = self
                .entries
                .iter()
                .position(|ev| {
                    matches!(
                        ev.payload,
                        BerryEventPayload::MessageDelta { .. }
                            | BerryEventPayload::ThinkingDelta { .. }
                    )
                })
                .or_else(|| (!self.entries.is_empty()).then_some(0));
            let Some(index) = index else { break };
            if let Some(ev) = self.entries.remove(index) {
                self.ids.remove(&ev.event_id);
                self.approx_bytes = self.approx_bytes.saturating_sub(event_size(&ev));
                self.dropped += 1;
                self.dirty = true;
            } else {
                break;
            }
        }
    }
}

fn event_size(ev: &BerryEvent) -> usize {
    serde_json::to_string(ev).map(|s| s.len()).unwrap_or(0)
}

/// Bounded durable spool of outbound events.
pub struct Spool {
    inner: Mutex<SpoolInner>,
}

impl Spool {
    /// Open (or create) the spool in `dir`, loading any existing entries.
    pub fn open(dir: &Path, max_events: usize, max_bytes: usize) -> Result<Self, String> {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("create spool dir {}: {e}", dir.display()))?;
        #[cfg(unix)]
        if let Some(name) = dir.file_name().and_then(|n| n.to_str())
            && name.starts_with("berry-")
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
        let file = dir.join(SPOOL_FILE_NAME);
        let mut entries: VecDeque<BerryEvent> = VecDeque::new();
        let mut ids: HashSet<String> = HashSet::new();
        let mut loaded_ok = true;
        match std::fs::read_to_string(&file) {
            Ok(raw) => {
                let mut corrupt = 0usize;
                let mut duplicates = 0usize;
                for line in raw.lines() {
                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    match serde_json::from_str::<BerryEvent>(line) {
                        Ok(event) => {
                            if ids.insert(event.event_id.clone()) {
                                entries.push_back(event);
                            } else {
                                duplicates += 1;
                            }
                        }
                        Err(_) => corrupt += 1,
                    }
                }
                if corrupt > 0 || duplicates > 0 {
                    tracing::warn!(
                        path = %file.display(),
                        corrupt,
                        duplicates,
                        "spool contained corrupt or duplicate entries; skipped"
                    );
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                tracing::warn!(path = %file.display(), error = %err, "failed to read spool file; starting empty");
                loaded_ok = false;
            }
        }
        let _ = loaded_ok;
        let mut inner = SpoolInner {
            entries,
            ids,
            approx_bytes: 0,
            dropped: 0,
            dirty: false,
            file,
            dir: dir.to_path_buf(),
            max_events: max_events.max(1),
            max_bytes: max_bytes.max(1),
        };
        let total: usize = inner.entries.iter().map(event_size).sum();
        inner.approx_bytes = total;
        let before = inner.entries.len();
        inner.drop_oldest_until_within_limits();
        // Always compact the file on open (drops corrupt/duplicate/over-cap lines).
        if before != inner.entries.len() {
            inner.dirty = true;
        }
        let spool = Self {
            inner: Mutex::new(inner),
        };
        {
            let mut guard = lock_or_recover(&spool.inner);
            if let Err(err) = rewrite_locked(&mut guard) {
                tracing::warn!(error = %err, "failed to compact spool on open");
            }
        }
        Ok(spool)
    }

    /// Append one event (durable line write + in-memory queue).
    pub fn append(&self, event: &BerryEvent) {
        use std::io::Write;
        let mut inner = lock_or_recover(&self.inner);
        if inner.ids.contains(&event.event_id) {
            return;
        }
        let line = match serde_json::to_string(event) {
            Ok(line) => line,
            Err(err) => {
                tracing::warn!(error = %err, "failed to serialize event for spool");
                return;
            }
        };
        if let Some(parent) = inner.file.parent()
            && let Err(err) = std::fs::create_dir_all(parent)
        {
            tracing::warn!(error = %err, "failed to create spool dir");
        }
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&inner.file) {
            Ok(mut file) => {
                if let Err(err) = file
                    .write_all(line.as_bytes())
                    .and_then(|_| file.write_all(b"\n"))
                    .and_then(|_| file.flush())
                {
                    tracing::warn!(error = %err, "failed to append event to spool file");
                }
            }
            Err(err) => {
                tracing::warn!(error = %err, path = %inner.file.display(), "failed to open spool file");
            }
        }
        inner.approx_bytes += line.len();
        inner.ids.insert(event.event_id.clone());
        inner.entries.push_back(event.clone());
        inner.drop_oldest_until_within_limits();
    }

    /// Number of pending events.
    pub fn pending_len(&self) -> usize {
        lock_or_recover(&self.inner).entries.len()
    }

    pub fn is_empty(&self) -> bool {
        lock_or_recover(&self.inner).entries.is_empty()
    }

    /// Number of events dropped due to the spool cap (this process/dir).
    pub fn dropped(&self) -> u64 {
        lock_or_recover(&self.inner).dropped
    }

    /// Clone the oldest `limit` pending events in order (they stay in the
    /// spool until acknowledged).
    pub fn take_pending(&self, limit: usize) -> Vec<BerryEvent> {
        let inner = lock_or_recover(&self.inner);
        inner.entries.iter().take(limit.max(1)).cloned().collect()
    }

    /// Snapshot all pending events.
    pub fn snapshot(&self) -> Vec<BerryEvent> {
        lock_or_recover(&self.inner)
            .entries
            .iter()
            .cloned()
            .collect()
    }

    /// Remove acknowledged (or permanently rejected) events by event id.
    /// Returns how many were removed.
    pub fn ack_ids(&self, ids: &[String]) -> usize {
        let mut removed = 0usize;
        {
            let mut inner = lock_or_recover(&self.inner);
            if ids.is_empty() || inner.entries.is_empty() {
                return 0;
            }
            let wanted: HashSet<String> = ids.iter().cloned().collect();
            let drained = std::mem::take(&mut inner.entries);
            let mut kept: VecDeque<BerryEvent> = VecDeque::with_capacity(drained.len());
            let mut bytes = 0usize;
            for ev in drained {
                if wanted.contains(&ev.event_id) && inner.ids.remove(&ev.event_id) {
                    removed += 1;
                } else {
                    bytes += event_size(&ev);
                    kept.push_back(ev);
                }
            }
            inner.entries = kept;
            inner.approx_bytes = bytes;
            if removed > 0 {
                inner.dirty = true;
            }
            // Amortize rewrites; a crash before the flush only means the hub
            // sees duplicate eventIds (deduplicated by (session_id, event_id)).
            if inner.dirty
                && (removed >= 64 || inner.entries.is_empty())
                && let Err(err) = rewrite_locked(&mut inner)
            {
                tracing::warn!(error = %err, "failed to flush spool after ack");
            }
        }
        removed
    }

    /// Rewrite the spool file with the current in-memory entries (atomic).
    pub fn flush(&self) {
        let mut inner = lock_or_recover(&self.inner);
        if inner.dirty
            && let Err(err) = rewrite_locked(&mut inner)
        {
            tracing::warn!(error = %err, "failed to flush spool");
        }
    }
}

impl Drop for Spool {
    fn drop(&mut self) {
        let mut inner = lock_or_recover(&self.inner);
        if inner.dirty {
            let _ = rewrite_locked(&mut inner);
        }
    }
}

/// Atomically rewrite `inner.file` from `inner.entries`.
fn rewrite_locked(inner: &mut SpoolInner) -> Result<(), String> {
    use std::io::Write;
    let content_capacity = inner.approx_bytes;
    let mut content = String::with_capacity(content_capacity);
    for ev in &inner.entries {
        if let Ok(line) = serde_json::to_string(ev) {
            content.push_str(&line);
            content.push('\n');
        }
    }
    std::fs::create_dir_all(&inner.dir)
        .map_err(|e| format!("create spool dir {}: {e}", inner.dir.display()))?;
    let nanos = SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = inner.dir.join(format!(
        ".{SPOOL_FILE_NAME}.tmp-{}-{nanos}",
        std::process::id()
    ));
    let write_result = (|| -> Result<(), String> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&tmp)
            .map_err(|e| format!("open {}: {e}", tmp.display()))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("write {}: {e}", tmp.display()))?;
        file.flush()
            .map_err(|e| format!("flush {}: {e}", tmp.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &inner.file)
            .map_err(|e| format!("rename {}: {e}", inner.file.display()))?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    if write_result.is_ok() {
        inner.dirty = false;
    }
    write_result
}

/// Encode a single event as a `runner.event` notification frame (no `id`,
/// fire-and-forget on the live connection).
pub fn encode_event_notification(event: &BerryEvent) -> Option<String> {
    let notif = RpcNotification {
        method: methods::RUNNER_EVENT.to_string(),
        params: Some(json!(RunnerEventBatch {
            events: vec![event.clone()],
        })),
    };
    serde_json::to_string(&notif).ok()
}

/// Extract event ids from a serialized `runner.event` frame (either the
/// notification or a request with an `id`).
fn event_ids_from_frame(text: &str) -> Vec<String> {
    if !text.contains(methods::RUNNER_EVENT) {
        return Vec::new();
    }
    let frame: AnyFrame = match serde_json::from_str(text) {
        Ok(frame) => frame,
        Err(_) => return Vec::new(),
    };
    if frame.method.as_deref() != Some(methods::RUNNER_EVENT) {
        return Vec::new();
    }
    let Some(params) = frame.params else {
        return Vec::new();
    };
    match serde_json::from_value::<RunnerEventBatch>(params) {
        Ok(batch) => batch.events.into_iter().map(|e| e.event_id).collect(),
        Err(_) => Vec::new(),
    }
}

struct OutboxState {
    tx: Option<mpsc::Sender<String>>,
    replaying: bool,
}

/// Spool-aware outbound frame sink shared by event emitters, command receipts
/// and the WebSocket loop.
pub struct Outbox {
    spool: Option<std::sync::Arc<Spool>>,
    state: Mutex<OutboxState>,
    /// Command receipts the hub never got because no connection was attached
    /// (a turn that ended while the hub was away): the latest receipt per
    /// command, sent on the next connection after hello.
    pending_receipts: Mutex<HashMap<String, String>>,
    /// Woken whenever a connection is attached again.
    live_again: tokio::sync::Notify,
    /// Woken whenever the attached connection goes away.
    gone: tokio::sync::Notify,
}

impl Outbox {
    pub fn new(spool: Option<std::sync::Arc<Spool>>) -> std::sync::Arc<Self> {
        std::sync::Arc::new(Self {
            spool,
            state: Mutex::new(OutboxState {
                tx: None,
                replaying: false,
            }),
            pending_receipts: Mutex::new(HashMap::new()),
            live_again: tokio::sync::Notify::new(),
            gone: tokio::sync::Notify::new(),
        })
    }

    /// Send a command receipt frame; when there is no connection (or its
    /// queue is gone) keep the latest receipt for `command_id` and send it
    /// once the next connection is up. A turn belongs to the runner across a
    /// drop, so the hub must still learn how its command ended.
    pub async fn send_receipt_frame(&self, command_id: &str, text: String) -> bool {
        let tx = lock_or_recover(&self.state).tx.clone();
        if let Some(tx) = tx
            && tx.send(text.clone()).await.is_ok()
        {
            lock_or_recover(&self.pending_receipts).remove(command_id);
            return true;
        }
        lock_or_recover(&self.pending_receipts).insert(command_id.to_string(), text);
        false
    }

    /// Send receipts kept while disconnected on the attached connection.
    pub async fn flush_receipt_frames(&self) {
        loop {
            let next = {
                let pending = lock_or_recover(&self.pending_receipts);
                pending
                    .iter()
                    .next()
                    .map(|(id, text)| (id.clone(), text.clone()))
            };
            let Some((id, text)) = next else {
                break;
            };
            let tx = lock_or_recover(&self.state).tx.clone();
            let sent = match tx {
                Some(tx) => tx.send(text).await.is_ok(),
                None => false,
            };
            if !sent {
                break;
            }
            lock_or_recover(&self.pending_receipts).remove(&id);
        }
    }

    pub fn spool(&self) -> Option<std::sync::Arc<Spool>> {
        self.spool.clone()
    }

    /// Attach the live connection's outbound queue (after `runner.hello`).
    pub fn attach(&self, tx: mpsc::Sender<String>) {
        let mut state = lock_or_recover(&self.state);
        state.tx = Some(tx);
        state.replaying = false;
        drop(state);
        self.live_again.notify_waiters();
    }

    /// Wait until a live connection is attached again (after a drop). Returns
    /// at once when one is. A caller with a deadline wraps this in a timeout.
    pub async fn wait_live(&self) {
        let notified = self.live_again.notified();
        if self.is_live() || self.has_connection() {
            return;
        }
        notified.await;
    }

    /// Wait until the attached connection goes away. Returns at once when
    /// there is none.
    pub async fn wait_gone(&self) {
        let notified = self.gone.notified();
        if !self.has_connection() {
            return;
        }
        notified.await;
    }

    /// Wake everything waiting on the connection either way — for a runner
    /// that stops, whose waiters have to look at why they wait.
    pub fn wake_all(&self) {
        self.live_again.notify_waiters();
        self.gone.notify_waiters();
    }

    /// Whether a connection is attached (even while its spool replay runs).
    pub fn has_connection(&self) -> bool {
        lock_or_recover(&self.state).tx.is_some()
    }

    /// Detach the live queue (connection closed). Subsequent events stay in
    /// the spool.
    pub fn detach(&self) {
        let mut state = lock_or_recover(&self.state);
        state.tx = None;
        state.replaying = false;
        drop(state);
        self.gone.notify_waiters();
    }

    /// Fail all in-flight sends while the spool is being replayed: live
    /// events keep appending to the spool and are delivered after the replay.
    pub fn begin_replay(&self) {
        lock_or_recover(&self.state).replaying = true;
    }

    /// Set `replaying = false` once the spool is empty. Returns `true` when
    /// live delivery resumed, `false` when new events arrived during replay.
    pub fn try_finish_replay(&self) -> bool {
        let mut state = lock_or_recover(&self.state);
        if let Some(spool) = &self.spool
            && !spool.is_empty()
        {
            return false;
        }
        state.replaying = false;
        true
    }

    pub fn is_live(&self) -> bool {
        let state = lock_or_recover(&self.state);
        state.tx.is_some() && !state.replaying
    }

    /// Send a non-event frame (receipt, terminal output, notification). Not
    /// spooled: when disconnected the frame is dropped with a warning.
    pub async fn send_raw(&self, text: String) -> bool {
        let tx = lock_or_recover(&self.state).tx.clone();
        match tx {
            Some(tx) => match tx.send(text).await {
                Ok(()) => true,
                Err(_) => {
                    tracing::warn!("outbound queue closed; dropping frame");
                    false
                }
            },
            None => {
                tracing::debug!("runner disconnected; dropping non-event frame");
                false
            }
        }
    }

    /// Send (or spool) one runner event. Returns `true` when the event was
    /// queued live or durably spooled.
    pub async fn send_event(&self, event: &BerryEvent) -> bool {
        if let Some(spool) = &self.spool {
            let tx = {
                let state = lock_or_recover(&self.state);
                // Appending under the state lock keeps ordering with replay.
                spool.append(event);
                if state.replaying {
                    None
                } else {
                    state.tx.clone()
                }
            };
            let Some(tx) = tx else {
                return true; // spooled only
            };
            let Some(text) = encode_event_notification(event) else {
                return true;
            };
            match tx.send(text).await {
                Ok(()) => true,
                Err(_) => {
                    // Stays in the spool and is replayed on reconnect.
                    tracing::warn!(
                        event_id = %event.event_id,
                        "outbound queue closed; event kept in spool"
                    );
                    false
                }
            }
        } else {
            let tx = lock_or_recover(&self.state).tx.clone();
            let Some(tx) = tx else {
                tracing::warn!("runner disconnected; dropping event (no spool configured)");
                return false;
            };
            let Some(text) = encode_event_notification(event) else {
                return false;
            };
            match tx.send(text).await {
                Ok(()) => true,
                Err(_) => {
                    tracing::warn!("outbound queue closed; dropping frame");
                    false
                }
            }
        }
    }

    /// Confirm that a frame was written to the WebSocket; if it was a
    /// `runner.event` frame, acknowledge its events out of the spool.
    pub fn confirm_frame(&self, text: &str) {
        let Some(spool) = &self.spool else {
            return;
        };
        let ids = event_ids_from_frame(text);
        if !ids.is_empty() {
            spool.ack_ids(&ids);
        }
    }

    /// Explicitly acknowledge event ids (used by the spool replay loop).
    pub fn ack_ids(&self, ids: &[String]) -> usize {
        match &self.spool {
            Some(spool) => spool.ack_ids(ids),
            None => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use berry_protocol::{BerryEventPayload, Channel};
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "berry-runner-spool-{tag}-{}-{nanos:x}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn event(session: &str, seq: i64) -> BerryEvent {
        let payload = BerryEventPayload::TurnStarted {
            trigger: Some("user_prompt".into()),
            started_modes: None,
            model: None,
            attempt: None,
        };
        let mut ev = BerryEvent::new(
            format!("evt-{session}-{seq}"),
            session,
            Channel::State,
            payload,
        );
        ev.source_seq = Some(seq);
        ev
    }

    #[test]
    fn spool_persists_across_reopen_and_skips_corrupt_lines() {
        let dir = temp_dir("persist");
        {
            let spool = Spool::open(&dir, 100, 1_000_000).unwrap();
            spool.append(&event("s1", 1));
            spool.append(&event("s1", 2));
            spool.flush();
        }
        // Inject a corrupt line and a duplicate of event 1.
        {
            let path = dir.join(SPOOL_FILE_NAME);
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            use std::io::Write;
            writeln!(file, "{{not valid json").unwrap();
            writeln!(file, "{}", serde_json::to_string(&event("s1", 1)).unwrap()).unwrap();
        }
        let spool = Spool::open(&dir, 100, 1_000_000).unwrap();
        let snap = spool.snapshot();
        let ids: Vec<&str> = snap.iter().map(|e| e.event_id.as_str()).collect();
        assert_eq!(ids, vec!["evt-s1-1", "evt-s1-2"]);
        // Compaction on open removed the corrupt/duplicate lines.
        let raw = std::fs::read_to_string(dir.join(SPOOL_FILE_NAME)).unwrap();
        assert_eq!(raw.lines().count(), 2);
        assert!(!raw.contains("not valid json"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spool_enforces_max_events_and_drops_oldest() {
        let dir = temp_dir("cap");
        let spool = Spool::open(&dir, 3, 1_000_000).unwrap();
        for seq in 1..=5 {
            spool.append(&event("s1", seq));
        }
        assert_eq!(spool.pending_len(), 3);
        assert_eq!(spool.dropped(), 2);
        let seqs: Vec<i64> = spool
            .snapshot()
            .iter()
            .filter_map(|e| e.source_seq)
            .collect();
        assert_eq!(seqs, vec![3, 4, 5]);
        spool.flush();
        let raw = std::fs::read_to_string(dir.join(SPOOL_FILE_NAME)).unwrap();
        assert_eq!(raw.lines().count(), 3);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spool_enforces_max_bytes() {
        let dir = temp_dir("bytes");
        let cap = event_size(&event("s1", 1)) + 8;
        let spool = Spool::open(&dir, 100, cap).unwrap();
        spool.append(&event("s1", 1));
        spool.append(&event("s1", 2));
        // The byte cap fits one entry: the oldest is dropped.
        assert_eq!(spool.pending_len(), 1);
        assert_eq!(spool.dropped(), 1);
        // A cap smaller than any single event drops everything.
        let dir2 = temp_dir("bytes-zero");
        let tiny = Spool::open(&dir2, 100, 1).unwrap();
        tiny.append(&event("s1", 1));
        tiny.append(&event("s1", 2));
        assert_eq!(tiny.pending_len(), 0);
        assert_eq!(tiny.dropped(), 2);
        let _ = std::fs::remove_dir_all(&dir2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spool_ack_removes_and_flushes_when_empty() {
        let dir = temp_dir("ack");
        let spool = Spool::open(&dir, 100, 1_000_000).unwrap();
        spool.append(&event("s1", 1));
        spool.append(&event("s1", 2));
        spool.append(&event("s1", 3));
        assert_eq!(
            spool.ack_ids(&["evt-s1-2".to_string()]),
            1,
            "ack removes the named event"
        );
        assert_eq!(spool.pending_len(), 2);
        assert_eq!(
            spool.ack_ids(&["evt-s1-1".to_string(), "evt-s1-3".to_string()]),
            2
        );
        assert_eq!(spool.pending_len(), 0);
        // Empty pending set flushes the file right away.
        let raw = std::fs::read_to_string(dir.join(SPOOL_FILE_NAME)).unwrap();
        assert!(
            raw.trim().is_empty(),
            "spool file must be compacted on empty: {raw:?}"
        );
        // Duplicate append of an already spooled id is ignored.
        spool.append(&event("s1", 1));
        spool.append(&event("s1", 1));
        assert_eq!(spool.pending_len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn take_pending_respects_limit_and_order() {
        let dir = temp_dir("take");
        let spool = Spool::open(&dir, 1000, 10_000_000).unwrap();
        for seq in 1..=300 {
            spool.append(&event("s1", seq));
        }
        let batch = spool.take_pending(SPOOL_MAX_BATCH);
        assert_eq!(batch.len(), 256);
        assert_eq!(batch[0].event_id, "evt-s1-1");
        assert_eq!(batch[255].event_id, "evt-s1-256");
        let rest = spool.take_pending(1000);
        assert_eq!(rest.len(), 300, "take_pending does not remove entries");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn confirm_frame_acknowledges_event_ids() {
        let dir = temp_dir("confirm");
        let spool = std::sync::Arc::new(Spool::open(&dir, 100, 1_000_000).unwrap());
        let outbox = Outbox::new(Some(spool.clone()));
        let ev = event("s1", 1);
        let frame = encode_event_notification(&ev).unwrap();
        spool.append(&ev);
        assert_eq!(spool.pending_len(), 1);
        outbox.confirm_frame(&frame);
        assert_eq!(spool.pending_len(), 0, "confirm removes the event");
        // Non-event frames are ignored.
        outbox.confirm_frame("{\"method\":\"runner.heartbeat\",\"params\":{}}");
        assert_eq!(spool.pending_len(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn outbox_spools_while_detached_and_sends_live_when_attached() {
        let dir = temp_dir("outbox");
        let spool = std::sync::Arc::new(Spool::open(&dir, 100, 1_000_000).unwrap());
        let outbox = Outbox::new(Some(spool.clone()));
        let (tx, mut rx) = mpsc::channel::<String>(16);
        // Detached: no live frame, event remains in the spool.
        let e1 = event("s1", 1);
        assert!(outbox.send_event(&e1).await);
        assert_eq!(spool.pending_len(), 1);
        assert!(rx.try_recv().is_err());
        // Attach: event is sent live AND spooled until confirmed.
        outbox.attach(tx);
        let e2 = event("s1", 2);
        assert!(outbox.send_event(&e2).await);
        let frame = rx.recv().await.expect("live frame");
        assert!(frame.contains("runner.event"));
        assert_eq!(
            spool.pending_len(),
            2,
            "unconfirmed live event stays spooled"
        );
        outbox.confirm_frame(&frame);
        assert_eq!(spool.pending_len(), 1);
        // Replay mode keeps events in the spool only.
        outbox.begin_replay();
        let e3 = event("s1", 3);
        assert!(outbox.send_event(&e3).await);
        assert!(rx.try_recv().is_err());
        assert_eq!(spool.pending_len(), 2);
        assert_eq!(
            event_ids_from_frame(&encode_event_notification(&e3).unwrap()),
            vec!["evt-s1-3".to_string()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn spool_dir_resolution_prefers_cli_then_env_then_state_dir() {
        let prev = std::env::var(SPOOL_DIR_ENV).ok();
        unsafe {
            std::env::remove_var(SPOOL_DIR_ENV);
        }
        assert_eq!(
            resolve_spool_dir(None, Some(Path::new("/state"))),
            Some(PathBuf::from("/state/spool"))
        );
        assert_eq!(resolve_spool_dir(None, None), None);
        assert_eq!(
            resolve_spool_dir(Some(Path::new("/cli")), Some(Path::new("/state"))),
            Some(PathBuf::from("/cli"))
        );
        unsafe {
            std::env::set_var(SPOOL_DIR_ENV, "/env-spool");
        }
        assert_eq!(
            resolve_spool_dir(None, Some(Path::new("/state"))),
            Some(PathBuf::from("/env-spool"))
        );
        unsafe {
            match prev {
                Some(v) => std::env::set_var(SPOOL_DIR_ENV, v),
                None => std::env::remove_var(SPOOL_DIR_ENV),
            }
        }
        assert_eq!(resolve_spool_max_events(None), DEFAULT_SPOOL_MAX_EVENTS);
        assert_eq!(resolve_spool_max_events(Some("12")), 12);
        assert_eq!(
            resolve_spool_max_events(Some("0")),
            DEFAULT_SPOOL_MAX_EVENTS
        );
        assert_eq!(resolve_spool_max_bytes(Some("1024")), 1024);
    }
}
