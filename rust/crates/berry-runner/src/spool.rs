//! H-09 offline event spool and the spool-aware outbound [`Outbox`].
//!
//! While a runner turn is running and the hub WebSocket drops, events produced
//! by the cancelled turn (and any other late events) must not be lost. Every
//! outbound `runner.event` is appended to `<spool_dir>/events.jsonl` first
//! (bounded by `BERRY_RUNNER_SPOOL_MAX_EVENTS` / `BERRY_RUNNER_SPOOL_MAX_BYTES`;
//! streaming deltas are evicted first, durable events last), then sent live in
//! batches (up to 64 events at once; a smaller one on the writer's interval
//! once the frame before it is answered) as `runner.event` **requests**. The hub's response (`{accepted, duplicates}` or an error)
//! acknowledges the batch: only then are those events removed from the spool —
//! not when the bytes reached the socket, so a half-open connection or a
//! refused batch keeps them for the next connection. A live batch the hub
//! did not account for is split in half; each half goes again as its own
//! request on the next flush, ahead of everything buffered after it. On
//! reconnect, after
//! `runner.hello` is accepted, pending spool entries are replayed in batches of
//! at most 256 (`RUNNER_EVENT_MAX_BATCH`) as `runner.event` requests. The hub
//! dedupes on `(session_id, event_id)`, so an event that was written just
//! before a crash is simply re-sent and deduplicated.
//!
//! Corruption tolerance: unparseable lines are skipped (and logged) on load;
//! duplicate event ids collapse to one entry.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

use berry_protocol::protocol::methods;
use berry_protocol::{BerryEvent, BerryEventPayload, RpcError, RpcRequest, RunnerEventBatch};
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
/// Max events one live `runner.event` request carries: a batch this size
/// leaves at once; a smaller one goes out on the writer's interval when no
/// earlier frame is still unanswered ([`Outbox::flush_live_events_paced`]).
pub const LIVE_BATCH_MAX: usize = 64;
/// Acknowledged bytes below this are left in the spool file even once they
/// outweigh the kept lines: writing a small file anew saves less than it costs.
pub const SPOOL_COMPACTION_MIN_BYTES: usize = 1024 * 1024;
/// How long the oldest buffered live event waits for an earlier frame's
/// answer before its frame goes out regardless.
pub const LIVE_PACING_MAX_WAIT: Duration = Duration::from_millis(200);
/// Prefix of a live batch request id (replay ids use `spool-replay-`).
pub const LIVE_BATCH_ID_PREFIX: &str = "live-batch-";
pub const SPOOL_FILE_NAME: &str = "events.jsonl";

/// Resolve the spool directory: CLI > env > `<state_dir>/spool` > disabled.
pub fn resolve_spool_dir(cli: Option<&Path>, state_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_spool_dir_with(cli, state_dir, &|name: &str| std::env::var(name).ok())
}

/// [`resolve_spool_dir`] with the environment handed in, so the resolution
/// is the same whatever process runs it.
pub fn resolve_spool_dir_with(
    cli: Option<&Path>,
    state_dir: Option<&Path>,
    env: &dyn Fn(&str) -> Option<String>,
) -> Option<PathBuf> {
    if let Some(dir) = cli
        && !dir.as_os_str().is_empty()
    {
        return Some(dir.to_path_buf());
    }
    if let Some(raw) = env(SPOOL_DIR_ENV).map(|raw| raw.trim().to_string())
        && !raw.is_empty()
    {
        return Some(PathBuf::from(raw));
    }
    // A/B generation runtime isolation: a generation without an explicit
    // spool path keeps its spool under its own `run/gen-<N>/spool`.
    if let Some(run_dir) = env(crate::ab::RUN_DIR_ENV)
        .map(|raw| raw.trim().to_string())
        .filter(|raw| !raw.is_empty())
    {
        return Some(PathBuf::from(run_dir).join("spool"));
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

/// One kept event, with what its line takes on disk.
struct SpoolEntry {
    event: BerryEvent,
    /// The length of this entry's line in the spool file, newline excluded.
    /// Kept so that taking the entry out is accounted without serializing it
    /// again: an answer used to cost a pass over every event still waiting,
    /// which grew with the backlog it was meant to shrink (2026-12-29).
    line_bytes: usize,
}

struct SpoolInner {
    entries: VecDeque<SpoolEntry>,
    ids: HashSet<String>,
    /// Approximate bytes of the kept entries' lines.
    approx_bytes: usize,
    /// Bytes the spool file holds: the kept entries' lines and the lines of
    /// entries acknowledged since the file was last written anew.
    file_bytes: usize,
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
                .position(|entry| {
                    matches!(
                        entry.event.payload,
                        BerryEventPayload::MessageDelta { .. }
                            | BerryEventPayload::ThinkingDelta { .. }
                    )
                })
                .or_else(|| (!self.entries.is_empty()).then_some(0));
            let Some(index) = index else { break };
            if let Some(entry) = self.entries.remove(index) {
                self.ids.remove(&entry.event.event_id);
                self.approx_bytes = self.approx_bytes.saturating_sub(entry.line_bytes);
                self.dropped += 1;
                self.dirty = true;
            } else {
                break;
            }
        }
    }
}

impl SpoolInner {
    /// The bytes the kept entries take in the spool file, newlines included.
    fn kept_file_bytes(&self) -> usize {
        self.approx_bytes + self.entries.len()
    }

    /// Whether the spool file is due to be written anew. It always is when
    /// nothing is kept (the file is emptied at once). Otherwise the lines of
    /// acknowledged entries in it must have grown to at least the kept lines
    /// and past a floor: writing the file anew costs a pass over every kept
    /// entry, so it waits until it saves at least as much as it costs.
    fn compaction_due(&self) -> bool {
        if self.entries.is_empty() {
            return true;
        }
        let kept = self.kept_file_bytes();
        let acknowledged = self.file_bytes.saturating_sub(kept);
        acknowledged >= SPOOL_COMPACTION_MIN_BYTES && acknowledged >= kept
    }
}

/// Bounded durable spool of outbound events.
pub struct Spool {
    inner: Mutex<SpoolInner>,
}

/// Durable pending command receipts persisted alongside `events.jsonl`
/// (Berry 2.1 `2.1-W1-04`: survives Runner restarts while disconnected).
const RECEIPTS_FILE_NAME: &str = "pending-receipts.json";

impl Spool {
    /// Load any crash-durable pending command receipts stored in the spool dir.
    pub fn load_pending_receipts(&self) -> HashMap<String, String> {
        let path = {
            let inner = lock_or_recover(&self.inner);
            inner.dir.join(RECEIPTS_FILE_NAME)
        };
        let Ok(raw) = std::fs::read_to_string(&path) else {
            return HashMap::new();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    /// Atomically persist `pending_receipts` (`0600` tmp + rename) so command
    /// receipts buffered while disconnected survive Runner restarts.
    pub fn save_pending_receipts(&self, receipts: &HashMap<String, String>) {
        let dir = {
            let inner = lock_or_recover(&self.inner);
            inner.dir.clone()
        };
        let path = dir.join(RECEIPTS_FILE_NAME);
        if receipts.is_empty() {
            let _ = std::fs::remove_file(&path);
            return;
        }
        let Ok(encoded) = serde_json::to_vec(receipts) else {
            return;
        };
        let tmp = dir.join(format!("{RECEIPTS_FILE_NAME}.tmp"));
        if std::fs::write(&tmp, &encoded).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            }
            let _ = std::fs::rename(&tmp, &path);
        }
    }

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
        let mut entries: VecDeque<SpoolEntry> = VecDeque::new();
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
                                entries.push_back(SpoolEntry {
                                    event,
                                    line_bytes: line.len(),
                                });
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
            file_bytes: 0,
            dropped: 0,
            dirty: false,
            file,
            dir: dir.to_path_buf(),
            max_events: max_events.max(1),
            max_bytes: max_bytes.max(1),
        };
        inner.approx_bytes = inner.entries.iter().map(|entry| entry.line_bytes).sum();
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
        inner.file_bytes += line.len() + 1;
        inner.approx_bytes += line.len();
        inner.ids.insert(event.event_id.clone());
        inner.entries.push_back(SpoolEntry {
            event: event.clone(),
            line_bytes: line.len(),
        });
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
        inner
            .entries
            .iter()
            .take(limit.max(1))
            .map(|entry| entry.event.clone())
            .collect()
    }

    /// Snapshot all pending events.
    pub fn snapshot(&self) -> Vec<BerryEvent> {
        lock_or_recover(&self.inner)
            .entries
            .iter()
            .map(|entry| entry.event.clone())
            .collect()
    }

    /// Remove acknowledged (or permanently rejected) events by event id.
    /// Returns how many were removed.
    ///
    /// The cost is that of the events named, never of the events still
    /// waiting: frames are answered in the order they left, so what an answer
    /// names is at the front of the spool and leaves from there.
    pub fn ack_ids(&self, ids: &[String]) -> usize {
        let mut removed = 0usize;
        {
            let mut inner = lock_or_recover(&self.inner);
            if ids.is_empty() || inner.entries.is_empty() {
                return 0;
            }
            let wanted: HashSet<&str> = ids.iter().map(String::as_str).collect();
            while let Some(entry) = inner.entries.front() {
                if !wanted.contains(entry.event.event_id.as_str()) {
                    break;
                }
                let entry = inner
                    .entries
                    .pop_front()
                    .expect("the front was just looked at");
                inner.ids.remove(&entry.event.event_id);
                inner.approx_bytes = inner.approx_bytes.saturating_sub(entry.line_bytes);
                removed += 1;
            }
            if removed < wanted.len() && wanted.iter().any(|id| inner.ids.contains(*id)) {
                // A name that is not at the front: an answer that overtook
                // another. Looked for in one pass over the rest; an answer
                // repeating names already gone finds nothing and costs one
                // lookup per name.
                let drained = std::mem::take(&mut inner.entries);
                let mut kept: VecDeque<SpoolEntry> = VecDeque::with_capacity(drained.len());
                for entry in drained {
                    if wanted.contains(entry.event.event_id.as_str())
                        && inner.ids.remove(&entry.event.event_id)
                    {
                        inner.approx_bytes = inner.approx_bytes.saturating_sub(entry.line_bytes);
                        removed += 1;
                    } else {
                        kept.push_back(entry);
                    }
                }
                inner.entries = kept;
            }
            if removed > 0 {
                inner.dirty = true;
            }
            // The file is written anew only when that pays for itself
            // ([`SpoolInner::compaction_due`]); until then an acknowledged
            // entry's line stays in it, and a crash before the rewrite only
            // means the hub sees duplicate eventIds (deduplicated by
            // (session_id, event_id)).
            if inner.dirty
                && inner.compaction_due()
                && let Err(err) = rewrite_locked(&mut inner)
            {
                tracing::warn!(error = %err, "failed to compact spool after ack");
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
    for entry in &inner.entries {
        if let Ok(line) = serde_json::to_string(&entry.event) {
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
        inner.file_bytes = content.len();
    }
    write_result
}

/// Encode one live `runner.event` **request** carrying `events` under `id`.
pub fn encode_event_request(id: &str, events: &[BerryEvent]) -> Option<String> {
    let request = RpcRequest {
        id: id.to_string(),
        method: methods::RUNNER_EVENT.to_string(),
        params: Some(json!(RunnerEventBatch {
            events: events.to_vec(),
        })),
    };
    serde_json::to_string(&request).ok()
}

struct OutboxState {
    tx: Option<mpsc::Sender<String>>,
    replaying: bool,
    /// Live events waiting to go out as one `runner.event` request.
    live_batch: Vec<BerryEvent>,
    /// When the oldest of `live_batch` was buffered (`None` while it is empty).
    live_batch_since: Option<Instant>,
    /// Frames to go again, each as it was, before anything buffered after it:
    /// a live batch the hub did not account for (its halves, once split), or
    /// one for which the outbound queue had no room.
    again: VecDeque<Vec<BerryEvent>>,
}

impl OutboxState {
    /// Forget the events buffered for the live connection (they stay in the
    /// spool).
    fn drop_live_batch(&mut self) {
        self.live_batch.clear();
        self.live_batch_since = None;
        self.again.clear();
    }

    /// Buffer one more event for the next live frame.
    fn buffer_live(&mut self, event: &BerryEvent) {
        if self.live_batch.is_empty() {
            self.live_batch_since = Some(Instant::now());
        }
        self.live_batch.push(event.clone());
    }

    /// The next frame to go out: what goes again first, else the events
    /// buffered — `None` when nothing waits.
    fn next_frame(&mut self) -> Option<Vec<BerryEvent>> {
        if let Some(again) = self.again.pop_front() {
            return Some(again);
        }
        if self.live_batch.is_empty() {
            return None;
        }
        self.live_batch_since = None;
        Some(std::mem::take(&mut self.live_batch))
    }

    /// Put a frame back at the head of the line.
    fn put_back(&mut self, events: Vec<BerryEvent>) {
        self.again.push_front(events);
    }
}

/// Why a frame did not go out.
enum NotSent {
    /// The connection is gone or replaying: the events stay in the spool.
    Gone,
    /// The outbound queue is full and the caller may not wait.
    NoRoom(Vec<BerryEvent>),
}

/// Spool-aware outbound frame sink shared by event emitters, command receipts
/// and the WebSocket loop.
pub struct Outbox {
    spool: Option<std::sync::Arc<Spool>>,
    state: Mutex<OutboxState>,
    /// Held by whoever is putting events on the wire, from taking what is
    /// buffered to having queued it — so that frames leave in the order
    /// their events were made, whoever flushes them. Two flushers used to
    /// race, the connection's interval and a turn ending (its receipt
    /// flushes first): each took a batch under the state lock and sent it
    /// outside it, and the later batch could reach the hub before the
    /// earlier one — a turn's `turn.ended` before its last events
    /// (2026-12-29).
    sending: tokio::sync::Mutex<()>,
    /// Command receipts the hub never got because no connection was attached
    /// (a turn that ended while the hub was away): the latest receipt per
    /// command, sent on the next connection after hello.
    pending_receipts: Mutex<HashMap<String, String>>,
    /// Woken whenever a connection is attached again.
    live_again: tokio::sync::Notify,
    /// Woken whenever the attached connection goes away.
    gone: tokio::sync::Notify,
    /// The live batches sent and not yet answered, by request id: the event
    /// ids leave the spool only when the hub says it accepted them.
    pending_live: Mutex<HashMap<String, Vec<BerryEvent>>>,
    /// Nanoseconds-free monotonic counter for live batch request ids.
    next_batch_id: AtomicU64,
}

impl Outbox {
    pub fn new(spool: Option<std::sync::Arc<Spool>>) -> std::sync::Arc<Self> {
        let initial_receipts = spool
            .as_ref()
            .map(|sp| sp.load_pending_receipts())
            .unwrap_or_default();
        std::sync::Arc::new(Self {
            spool,
            state: Mutex::new(OutboxState {
                tx: None,
                replaying: false,
                live_batch: Vec::new(),
                live_batch_since: None,
                again: VecDeque::new(),
            }),
            sending: tokio::sync::Mutex::new(()),
            pending_receipts: Mutex::new(initial_receipts),
            live_again: tokio::sync::Notify::new(),
            gone: tokio::sync::Notify::new(),
            pending_live: Mutex::new(HashMap::new()),
            next_batch_id: AtomicU64::new(0),
        })
    }

    fn persist_receipts(&self, map: &HashMap<String, String>) {
        if let Some(sp) = &self.spool {
            sp.save_pending_receipts(map);
        }
    }

    /// Send a command receipt frame; when there is no connection (or its
    /// queue is gone) keep the latest receipt for `command_id` and send it
    /// once the next connection is up. A turn belongs to the runner across a
    /// drop, so the hub must still learn how its command ended.
    pub async fn send_receipt_frame(&self, command_id: &str, text: String) -> bool {
        let _sending = self.sending.lock().await;
        // The events before the receipt go out first, in their own request.
        self.flush_held(true).await;
        let tx = lock_or_recover(&self.state).tx.clone();
        if let Some(tx) = tx
            && tx.send(text.clone()).await.is_ok()
        {
            let mut pending = lock_or_recover(&self.pending_receipts);
            if pending.remove(command_id).is_some() {
                self.persist_receipts(&pending);
            }
            return true;
        }
        let mut pending = lock_or_recover(&self.pending_receipts);
        pending.insert(command_id.to_string(), text);
        self.persist_receipts(&pending);
        false
    }

    /// Send receipts kept while disconnected on the attached connection.
    pub async fn flush_receipt_frames(&self) {
        let _sending = self.sending.lock().await;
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
            let mut pending = lock_or_recover(&self.pending_receipts);
            pending.remove(&id);
            self.persist_receipts(&pending);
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
        // The spool holds these events; the next connection replays them.
        state.drop_live_batch();
        drop(state);
        lock_or_recover(&self.pending_live).clear();
        self.gone.notify_waiters();
    }

    /// Fail all in-flight sends while the spool is being replayed: live
    /// events keep appending to the spool and are delivered after the replay.
    pub fn begin_replay(&self) {
        let mut state = lock_or_recover(&self.state);
        state.replaying = true;
        // Anything unsent is in the spool already and comes back in the replay.
        state.drop_live_batch();
        drop(state);
        lock_or_recover(&self.pending_live).clear();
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

    /// Nothing is waiting to go out or to be acknowledged by the hub: the
    /// spool is empty, no live batch is in flight or held back, the outbound
    /// queue has drained, and no command receipt is still waiting for a
    /// connection. A graceful exit (an upgrade or restart) waits for this so
    /// the last turn's events and receipt reach the hub before this process
    /// ends.
    pub fn is_quiet(&self) -> bool {
        if self.spool.as_ref().is_some_and(|spool| !spool.is_empty()) {
            return false;
        }
        {
            let state = lock_or_recover(&self.state);
            if !state.live_batch.is_empty() || !state.again.is_empty() {
                return false;
            }
            if let Some(tx) = &state.tx
                && tx.capacity() < tx.max_capacity()
            {
                return false;
            }
        }
        lock_or_recover(&self.pending_live).is_empty()
            && lock_or_recover(&self.pending_receipts).is_empty()
    }

    /// Send a non-event frame (receipt, terminal output, notification). Not
    /// spooled: when disconnected the frame is dropped with a warning.
    pub async fn send_raw(&self, text: String) -> bool {
        // On the wire after the events made before it, whichever flusher is
        // under way.
        let _sending = self.sending.lock().await;
        self.flush_held(true).await;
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

    /// Put a frame of the connection's own on its queue without waiting —
    /// for the loop that drains that queue, which must not wait on it: its
    /// heartbeat. Not ordered with events. `false` when the queue is full or
    /// gone, and the frame is dropped (the next heartbeat is an interval
    /// away).
    pub fn post(&self, text: String) -> bool {
        lock_or_recover(&self.state)
            .tx
            .clone()
            .is_some_and(|tx| tx.try_send(text).is_ok())
    }

    /// Send (or spool) one runner event. Returns `true` when the event was
    /// queued live or durably spooled.
    pub async fn send_event(&self, event: &BerryEvent) -> bool {
        let full_batch;
        {
            let mut state = lock_or_recover(&self.state);
            if let Some(spool) = &self.spool {
                // Appending under the state lock keeps ordering with replay.
                spool.append(event);
                if !state.replaying && state.tx.is_some() {
                    state.buffer_live(event);
                }
            } else if state.replaying || state.tx.is_none() {
                tracing::warn!("runner disconnected; dropping event (no spool configured)");
                return false;
            } else {
                state.buffer_live(event);
            }
            full_batch = state.live_batch.len() >= LIVE_BATCH_MAX;
        }
        if full_batch {
            self.flush_live_events().await;
        }
        true
    }

    /// Send the events buffered for the live connection as `runner.event`
    /// requests, in order. Called before every non-event frame and when a
    /// full frame is buffered; the connection's own interval goes through
    /// [`Self::flush_live_events_paced`]. Detached or replaying, the events
    /// stay in the spool only.
    pub async fn flush_live_events(&self) {
        let _sending = self.sending.lock().await;
        self.flush_held(true).await;
    }

    /// The connection's interval for live events. While an earlier live frame
    /// of this connection is still unanswered, what is buffered keeps
    /// accumulating — unless the oldest of it has waited
    /// [`LIVE_PACING_MAX_WAIT`], or a full frame is buffered, which leaves at
    /// once in [`Outbox::send_event`]. The next frame is then sized by how
    /// long the hub took to answer the last one: a hub that is busy is sent
    /// fewer, fuller frames instead of a steady fifty a second it cannot keep
    /// up with, each with its own transaction per session (2026-12-29).
    ///
    /// The interval runs on the connection's own loop, so it neither waits
    /// for another sender nor for room in the outbound queue — it is what
    /// makes room; another sender mid-flight is left to finish first, and
    /// what does not fit waits here for the next interval.
    pub async fn flush_live_events_paced(&self) {
        let due = {
            let state = lock_or_recover(&self.state);
            state.live_batch.is_empty()
                || state
                    .live_batch_since
                    .is_none_or(|since| since.elapsed() >= LIVE_PACING_MAX_WAIT)
                || lock_or_recover(&self.pending_live).is_empty()
        };
        if !due {
            return;
        }
        let Ok(_sending) = self.sending.try_lock() else {
            return;
        };
        self.flush_held(false).await;
    }

    /// Take what is waiting and queue it as `runner.event` requests, in
    /// order; with [`Outbox::sending`] held by the caller.
    ///
    /// `waiting` says whether the caller may wait for room in the outbound
    /// queue. One that may not leaves what does not fit at the head of the
    /// line and returns.
    async fn flush_held(&self, waiting: bool) {
        for _ in 0..64 {
            let events = {
                let mut state = lock_or_recover(&self.state);
                if state.replaying || state.tx.is_none() {
                    state.drop_live_batch();
                    return;
                }
                state.next_frame()
            };
            let Some(events) = events else {
                return;
            };
            match self.send_batch(events, waiting).await {
                Ok(()) => {}
                Err(NotSent::Gone) => return,
                Err(NotSent::NoRoom(events)) => {
                    let mut state = lock_or_recover(&self.state);
                    if !state.replaying && state.tx.is_some() {
                        state.put_back(events);
                    }
                    return;
                }
            }
        }
    }

    /// Queue one batch as `runner.event` requests of at most
    /// [`LIVE_BATCH_MAX`] events; the event ids stay in the spool until
    /// [`Outbox::handle_event_response`] hears the hub accepted them. What
    /// is not queued — the connection gone, or no room for it — is `Err`.
    async fn send_batch(&self, events: Vec<BerryEvent>, waiting: bool) -> Result<(), NotSent> {
        let chunks: Vec<Vec<BerryEvent>> = events
            .chunks(LIVE_BATCH_MAX)
            .map(<[BerryEvent]>::to_vec)
            .collect();
        for (index, chunk) in chunks.iter().enumerate() {
            let tx = {
                let state = lock_or_recover(&self.state);
                if state.replaying || state.tx.is_none() {
                    return Err(NotSent::Gone);
                }
                state.tx.clone()
            };
            let Some(tx) = tx else {
                return Err(NotSent::Gone);
            };
            let n = self.next_batch_id.fetch_add(1, Ordering::Relaxed) + 1;
            let id = format!("{LIVE_BATCH_ID_PREFIX}{n}");
            let Some(text) = encode_event_request(&id, chunk) else {
                tracing::warn!("failed to serialize a live event batch");
                continue;
            };
            let tracked = self.spool.is_some();
            if tracked {
                lock_or_recover(&self.pending_live).insert(id.clone(), chunk.clone());
            }
            let sent = if waiting {
                tx.send(text).await.is_ok()
            } else {
                matches!(tx.try_send(text), Ok(()))
            };
            if sent {
                continue;
            }
            if tracked {
                lock_or_recover(&self.pending_live).remove(&id);
            }
            // This chunk and the rest of the batch are not out.
            let unsent: Vec<BerryEvent> = chunks[index..].concat();
            return if tx.is_closed() {
                tracing::warn!(
                    events = unsent.len(),
                    "outbound queue closed; live event batch kept in the spool"
                );
                Err(NotSent::Gone)
            } else {
                Err(NotSent::NoRoom(unsent))
            };
        }
        Ok(())
    }

    /// Handle the hub's answer to a live batch request (id `live-batch-*`).
    /// Returns `false` when `id` is not a live batch request.
    ///
    /// On `{accepted, duplicates}` accounting for every event in the batch,
    /// those ids leave the spool. On an error (or a response that does not
    /// account for them) a batch of more than one event is split in half and
    /// goes again, each half as its own request; a single event stays in the
    /// spool for the next replay rather than being lost. What goes again is
    /// ahead of everything buffered after it, and leaves on the next flush:
    /// sent from here it overtook what was queued meanwhile, and the hub's
    /// answers are read by the connection's own loop, which must not wait on
    /// its outbound queue.
    pub async fn handle_event_response(
        &self,
        id: &str,
        error: Option<&RpcError>,
        result: Option<&serde_json::Value>,
    ) -> bool {
        if !id.starts_with(LIVE_BATCH_ID_PREFIX) {
            return false;
        }
        let Some(events) = lock_or_recover(&self.pending_live).remove(id) else {
            return true;
        };
        let total = events.len();
        let accounted = error.is_none()
            && result
                .and_then(|r| {
                    let accepted = r.get("accepted")?.as_u64()?;
                    let duplicates = r.get("duplicates")?.as_u64()?;
                    Some(accepted + duplicates >= total as u64)
                })
                .unwrap_or(false);
        if accounted {
            let ids: Vec<String> = events.iter().map(|e| e.event_id.clone()).collect();
            self.ack_ids(&ids);
            return true;
        }
        tracing::warn!(
            request_id = id,
            events = total,
            error = ?error,
            result = ?result,
            "the hub did not accept a live event batch"
        );
        if events.len() > 1 {
            let mid = events.len() / 2;
            let (left, right) = events.split_at(mid);
            let mut state = lock_or_recover(&self.state);
            if !state.replaying && state.tx.is_some() {
                state.again.push_back(right.to_vec());
                state.again.push_front(left.to_vec());
            }
        } else if let Some(event) = events.first() {
            tracing::warn!(
                event_id = %event.event_id,
                event_type = event.payload.type_name(),
                "an event was refused; kept in the spool for replay"
            );
        }
        true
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
    use berry_protocol::{AnyFrame, Channel};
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
        let cap = serde_json::to_string(&event("s1", 1)).unwrap().len() + 8;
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
        // Attach: the event is buffered for a live batch and stays spooled.
        outbox.attach(tx);
        let e2 = event("s1", 2);
        assert!(outbox.send_event(&e2).await);
        assert!(rx.try_recv().is_err(), "buffered until the batch flushes");
        outbox.flush_live_events().await;
        let frame = rx.recv().await.expect("live batch frame");
        let parsed: AnyFrame = serde_json::from_str(&frame).expect("frame json");
        let id = parsed
            .id
            .clone()
            .expect("a live batch is a request with an id");
        assert!(id.starts_with(LIVE_BATCH_ID_PREFIX), "{id}");
        assert!(frame.contains("runner.event"));
        assert_eq!(
            spool.pending_len(),
            2,
            "events stay spooled until the hub accepts the batch"
        );
        let accepted = json!({"accepted": 1, "duplicates": 0});
        assert!(
            outbox
                .handle_event_response(&id, None, Some(&accepted))
                .await
        );
        assert_eq!(spool.pending_len(), 1, "only the accepted event left");
        // Replay mode keeps events in the spool only.
        outbox.begin_replay();
        let e3 = event("s1", 3);
        assert!(outbox.send_event(&e3).await);
        assert!(rx.try_recv().is_err());
        assert_eq!(spool.pending_len(), 2);
        assert!(
            rx.try_recv().is_err(),
            "nothing goes out while the spool is replayed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_answer_costs_what_it_names_and_the_file_waits_until_rewriting_pays() {
        let dir = temp_dir("ack-cost");
        let spool = Spool::open(&dir, 200_000, 64_000_000).unwrap();
        let line = serde_json::to_string(&event("s1", 1)).unwrap().len() + 1;
        // Enough lines that the acknowledged ones can outweigh the kept ones
        // past the floor.
        let floor_lines = SPOOL_COMPACTION_MIN_BYTES / line;
        let total = 2 * floor_lines + 2_000;
        let names: Vec<String> = (1..=total).map(|seq| format!("evt-s1-{seq}")).collect();
        for seq in 1..=total {
            spool.append(&event("s1", seq as i64));
        }
        let file = || std::fs::read_to_string(dir.join(SPOOL_FILE_NAME)).unwrap();
        assert_eq!(file().lines().count(), total);

        // A small answer takes what it names; 64 lines are no reason to write
        // the file anew.
        assert_eq!(spool.ack_ids(&names[..64]), 64);
        assert_eq!(spool.pending_len(), total - 64);
        assert_eq!(
            file().lines().count(),
            total,
            "not written anew for 64 lines"
        );

        // A name that is not at the front is found, the order of the rest is
        // kept, and a name already gone counts for nothing.
        let late = [
            names[total - 1].clone(),
            names[0].clone(),
            names[65].clone(),
        ];
        assert_eq!(spool.ack_ids(&late), 2);
        assert_eq!(spool.pending_len(), total - 66);
        let kept: Vec<String> = spool
            .snapshot()
            .iter()
            .map(|e| e.event_id.clone())
            .collect();
        assert_eq!(kept[..2], ["evt-s1-65", "evt-s1-67"]);
        assert!(kept.iter().all(|id| id != &names[total - 1]));
        // An answer repeating names already gone removes nothing.
        assert_eq!(spool.ack_ids(&names[..64]), 0);
        assert_eq!(spool.pending_len(), total - 66);

        // Acknowledged lines past the floor, but fewer than the kept lines:
        // the file stays as it is.
        let cut = floor_lines + 500;
        assert_eq!(spool.ack_ids(&names[67..cut]), cut - 67);
        assert!(spool.pending_len() * line > SPOOL_COMPACTION_MIN_BYTES);
        assert_eq!(file().lines().count(), total);

        // Once they outweigh the kept lines the file is written anew, with
        // the kept lines only.
        let half = (total - cut) / 2 + 1;
        assert_eq!(spool.ack_ids(&names[cut..cut + half]), half);
        let raw = file();
        let on_disk: Vec<String> = raw
            .lines()
            .map(|line| serde_json::from_str::<BerryEvent>(line).unwrap().event_id)
            .collect();
        let kept: Vec<String> = spool
            .snapshot()
            .iter()
            .map(|e| e.event_id.clone())
            .collect();
        assert_eq!(on_disk, kept, "the kept lines only, in their order");
        let live = spool.pending_len();
        assert_eq!(
            kept[..3],
            ["evt-s1-65", "evt-s1-67", names[cut + half].as_str()]
        );

        // The rest acknowledged empties the file.
        let rest: Vec<String> = spool
            .snapshot()
            .iter()
            .map(|e| e.event_id.clone())
            .collect();
        assert_eq!(spool.ack_ids(&rest), live);
        assert_eq!(spool.pending_len(), 0);
        assert!(file().trim().is_empty(), "emptied at once");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn an_unanswered_frame_holds_the_next_one_back_unless_it_is_full_or_old() {
        let dir = temp_dir("paced");
        let spool = std::sync::Arc::new(Spool::open(&dir, 1_000, 10_000_000).unwrap());
        let outbox = Outbox::new(Some(spool.clone()));
        let (tx, mut rx) = mpsc::channel::<String>(256);
        outbox.attach(tx);
        assert!(outbox.send_event(&event("s1", 1)).await);
        outbox.flush_live_events_paced().await;
        let (first, ids) = batches_from(&rx.recv().await.expect("first frame"));
        assert_eq!(ids, vec!["evt-s1-1"]);

        // The hub has not answered: a smaller frame keeps accumulating.
        for seq in 2..=LIVE_BATCH_MAX {
            assert!(outbox.send_event(&event("s1", seq as i64)).await);
        }
        outbox.flush_live_events_paced().await;
        assert!(
            rx.try_recv().is_err(),
            "{} events wait for the answer",
            LIVE_BATCH_MAX - 1
        );

        // A full frame does not wait for it.
        assert!(
            outbox
                .send_event(&event("s1", LIVE_BATCH_MAX as i64 + 1))
                .await
        );
        let (second, ids) = batches_from(&rx.recv().await.expect("a full frame leaves at once"));
        assert_eq!(ids.len(), LIVE_BATCH_MAX);

        // Nor does one whose oldest event has waited long enough.
        let last = LIVE_BATCH_MAX as i64 + 2;
        assert!(outbox.send_event(&event("s1", last)).await);
        lock_or_recover(&outbox.state).live_batch_since =
            Some(Instant::now() - LIVE_PACING_MAX_WAIT);
        outbox.flush_live_events_paced().await;
        let (third, ids) = batches_from(&rx.recv().await.expect("an old event does not wait"));
        assert_eq!(ids, vec![format!("evt-s1-{last}")]);

        // Every frame answered: the interval flushes a small frame again.
        let ok = |accepted: u64| json!({"accepted": accepted, "duplicates": 0});
        for (id, events) in [(first, 1u64), (second, LIVE_BATCH_MAX as u64), (third, 1)] {
            assert!(
                outbox
                    .handle_event_response(&id, None, Some(&ok(events)))
                    .await
            );
        }
        assert_eq!(spool.pending_len(), 0);
        assert!(outbox.send_event(&event("s1", last + 1)).await);
        outbox.flush_live_events_paced().await;
        let (_, ids) = batches_from(&rx.recv().await.expect("answered: no longer held back"));
        assert_eq!(ids, vec![format!("evt-s1-{}", last + 1)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn batches_from(frame: &str) -> (String, Vec<String>) {
        let parsed: AnyFrame = serde_json::from_str(frame).expect("frame json");
        let id = parsed.id.clone().expect("request id");
        let params = parsed.params.expect("params");
        let batch: RunnerEventBatch = serde_json::from_value(params).expect("batch");
        (id, batch.events.into_iter().map(|e| e.event_id).collect())
    }

    #[tokio::test]
    async fn a_refused_live_batch_is_split_and_retried() {
        let dir = temp_dir("split");
        let spool = std::sync::Arc::new(Spool::open(&dir, 100, 1_000_000).unwrap());
        let outbox = Outbox::new(Some(spool.clone()));
        let (tx, mut rx) = mpsc::channel::<String>(16);
        outbox.attach(tx);
        assert!(outbox.send_event(&event("s1", 1)).await);
        assert!(outbox.send_event(&event("s1", 2)).await);
        outbox.flush_live_events().await;
        let frame = rx.recv().await.expect("first batch");
        let (id, ids) = batches_from(&frame);
        assert_eq!(ids, vec!["evt-s1-1", "evt-s1-2"]);

        // The hub refuses the two-event batch: both stay spooled. An event
        // made after them is buffered meanwhile.
        let err = RpcError::new("invalid_params", "bad batch");
        assert!(outbox.handle_event_response(&id, Some(&err), None).await);
        assert_eq!(spool.pending_len(), 2);
        assert!(
            rx.try_recv().is_err(),
            "nothing is sent from the hub's answer itself"
        );
        assert!(outbox.send_event(&event("s1", 3)).await);
        // They go again as two single-event requests — ahead of the later
        // event, which follows them.
        outbox.flush_live_events().await;
        let left = rx.recv().await.expect("left half");
        let right = rx.recv().await.expect("right half");
        let (left_id, left_ids) = batches_from(&left);
        let (right_id, right_ids) = batches_from(&right);
        assert_eq!(left_ids, vec!["evt-s1-1"]);
        assert_eq!(right_ids, vec!["evt-s1-2"]);
        let (_, later) = batches_from(&rx.recv().await.expect("the later event follows"));
        assert_eq!(later, vec!["evt-s1-3"]);
        let ok = json!({"accepted": 1, "duplicates": 0});
        for id in [left_id, right_id] {
            assert!(outbox.handle_event_response(&id, None, Some(&ok)).await);
        }
        assert_eq!(
            spool.pending_len(),
            1,
            "the later event is not answered yet"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_single_refused_event_stays_in_the_spool() {
        let dir = temp_dir("refused");
        let spool = std::sync::Arc::new(Spool::open(&dir, 100, 1_000_000).unwrap());
        let outbox = Outbox::new(Some(spool.clone()));
        let (tx, mut rx) = mpsc::channel::<String>(16);
        outbox.attach(tx);
        assert!(outbox.send_event(&event("s1", 1)).await);
        outbox.flush_live_events().await;
        let frame = rx.recv().await.expect("single batch");
        let (id, ids) = batches_from(&frame);
        assert_eq!(ids, vec!["evt-s1-1"]);
        let err = RpcError::new("invalid_params", "bad event");
        assert!(outbox.handle_event_response(&id, Some(&err), None).await);
        assert_eq!(
            spool.pending_len(),
            1,
            "a refused single event is not confirmed out of the spool"
        );
        assert!(
            rx.try_recv().is_err(),
            "a single event is not split or retried in a loop"
        );
        // A response that does not account for every event splits the batch.
        let dir2 = temp_dir("short");
        let spool2 = std::sync::Arc::new(Spool::open(&dir2, 100, 1_000_000).unwrap());
        let outbox2 = Outbox::new(Some(spool2.clone()));
        let (tx2, mut rx2) = mpsc::channel::<String>(16);
        outbox2.attach(tx2);
        assert!(outbox2.send_event(&event("s1", 1)).await);
        assert!(outbox2.send_event(&event("s1", 2)).await);
        outbox2.flush_live_events().await;
        let frame = rx2.recv().await.expect("first batch");
        let (id, _) = batches_from(&frame);
        let short = json!({"accepted": 1, "duplicates": 0});
        assert!(outbox2.handle_event_response(&id, None, Some(&short)).await);
        assert_eq!(spool2.pending_len(), 2, "not confirmed when unaccounted");
        outbox2.flush_live_events().await;
        assert!(rx2.recv().await.is_some(), "split halves go out again");
        assert!(rx2.recv().await.is_some(), "both of them");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[tokio::test]
    async fn live_batch_flushes_at_the_batch_limit() {
        let dir = temp_dir("limit");
        let spool = std::sync::Arc::new(Spool::open(&dir, 500, 10_000_000).unwrap());
        let outbox = Outbox::new(Some(spool.clone()));
        let (tx, mut rx) = mpsc::channel::<String>(16);
        outbox.attach(tx);
        for seq in 1..=LIVE_BATCH_MAX {
            assert!(outbox.send_event(&event("s1", seq as i64)).await);
        }
        let frame = tokio::time::timeout(std::time::Duration::from_secs(1), rx.recv())
            .await
            .expect("a full batch flushes without the timer")
            .expect("batch frame");
        let (_, ids) = batches_from(&frame);
        assert_eq!(ids.len(), LIVE_BATCH_MAX);
        assert_eq!(spool.pending_len(), LIVE_BATCH_MAX);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A turn ends while the connection's interval is mid-flight with the
    /// turn's earlier events: the receipt's flush waits for that frame, and
    /// nothing overtakes it.
    #[tokio::test]
    async fn the_connections_own_frames_are_queued_without_waiting_for_room() {
        let outbox = Outbox::new(None);
        assert!(
            !outbox.post("before any connection".into()),
            "no connection: not kept"
        );
        let (tx, mut rx) = mpsc::channel::<String>(1);
        outbox.attach(tx);
        assert!(outbox.post("heartbeat 1".into()));
        assert!(
            !outbox.post("heartbeat 2".into()),
            "the queue holds one frame: the second is dropped, not waited for"
        );
        assert_eq!(rx.try_recv().as_deref(), Ok("heartbeat 1"));
        outbox.detach();
        assert!(!outbox.post("after the connection".into()));
    }

    #[tokio::test]
    async fn the_interval_leaves_a_sender_mid_flight_to_finish_first() {
        let outbox = Outbox::new(None);
        let (tx, mut rx) = mpsc::channel::<String>(1);
        tx.try_send("a frame still on the wire".to_string())
            .expect("fill the queue");
        outbox.attach(tx);
        for seq in 1..=2 {
            assert!(outbox.send_event(&event("s1", seq)).await);
        }
        // Another flusher has taken these two and is waiting for room.
        let mid_flight = {
            let outbox = outbox.clone();
            tokio::spawn(async move { outbox.flush_live_events().await })
        };
        while !lock_or_recover(&outbox.state).live_batch.is_empty() {
            tokio::task::yield_now().await;
        }
        assert!(outbox.send_event(&event("s1", 3)).await);
        // The connection's own interval: back at once, and with nothing —
        // the later event does not overtake the frame that is waiting.
        tokio::time::timeout(Duration::from_secs(5), outbox.flush_live_events_paced())
            .await
            .expect("the interval never waits for another sender");
        assert_eq!(
            rx.len(),
            1,
            "nothing new on the wire: only the frame that was there"
        );

        // Room is made — the queue holds one frame, so each is read as it
        // goes: the first frame, then what the mid-flight flusher took, then
        // the later event behind it.
        assert_eq!(
            rx.recv().await.as_deref(),
            Some("a frame still on the wire")
        );
        let (_, ids) = batches_from(&rx.recv().await.expect("the events taken first"));
        assert_eq!(ids, vec!["evt-s1-1", "evt-s1-2"]);
        let (_, ids) = batches_from(&rx.recv().await.expect("the later event, behind them"));
        assert_eq!(ids, vec!["evt-s1-3"]);
        mid_flight.await.expect("the mid-flight flush ends");

        // The turn's receipt, on another task, as it is in the runner: its
        // flush sends the last event before it.
        assert!(outbox.send_event(&event("s1", 4)).await);
        let receipt = {
            let outbox = outbox.clone();
            tokio::spawn(async move { outbox.send_receipt_frame("cmd-1", "receipt".into()).await })
        };
        let (_, ids) = batches_from(&rx.recv().await.expect("the last event"));
        assert_eq!(ids, vec!["evt-s1-4"]);
        assert_eq!(
            rx.recv().await.as_deref(),
            Some("receipt"),
            "the receipt follows the last event"
        );
        assert!(receipt.await.expect("the receipt task"));
    }

    /// Read what is queued, as event ids.
    fn queued(rx: &mut mpsc::Receiver<String>) -> Vec<String> {
        let mut seen = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            seen.extend(batches_from(&frame).1);
        }
        seen
    }

    /// What the connection's interval cannot queue, the outbound queue being
    /// full, waits at the head of the line for its next tick — the interval
    /// is what makes room, so it does not wait for it.
    #[tokio::test]
    async fn what_the_interval_cannot_queue_now_waits_for_its_next_tick_in_order() {
        // One tick of the connection's interval, which must always come back.
        async fn tick(outbox: &Outbox) {
            tokio::time::timeout(Duration::from_secs(5), outbox.flush_live_events_paced())
                .await
                .expect("the interval does not wait for room");
        }

        let outbox = Outbox::new(None);
        let (tx, mut rx) = mpsc::channel::<String>(1);
        outbox.attach(tx);
        // A full frame leaves at once as its events are made, and fills the
        // queue.
        for seq in 1..=LIVE_BATCH_MAX as i64 {
            assert!(outbox.send_event(&event("s1", seq)).await);
        }
        assert_eq!(rx.len(), 1, "the full frame, and nothing else fits");

        // An event made while the queue is full: the interval does not wait
        // for room, and does not lose it.
        assert!(
            outbox
                .send_event(&event("s1", LIVE_BATCH_MAX as i64 + 1))
                .await
        );
        tick(&outbox).await;
        assert_eq!(rx.len(), 1, "nothing new on the wire");
        // Another is made behind it.
        let last = LIVE_BATCH_MAX as i64 + 2;
        assert!(outbox.send_event(&event("s1", last)).await);

        // Room: one frame fits per tick, the earlier first; the other waits
        // for the next tick.
        let mut seen = queued(&mut rx);
        assert_eq!(seen.len(), LIVE_BATCH_MAX);
        tick(&outbox).await;
        seen.extend(queued(&mut rx));
        assert_eq!(
            seen.len(),
            LIVE_BATCH_MAX + 1,
            "the earlier of the two, first"
        );
        tick(&outbox).await;
        seen.extend(queued(&mut rx));
        let all: Vec<String> = (1..=last).map(|seq| format!("evt-s1-{seq}")).collect();
        assert_eq!(seen, all, "every event once, in the order made");
    }

    #[test]
    fn spool_dir_resolution_prefers_cli_then_env_then_state_dir() {
        // The environment is a table here, not the process's: whatever this
        // test binary inherited says nothing about where a spool goes.
        let nothing = |_: &str| None::<String>;
        assert_eq!(
            resolve_spool_dir_with(None, Some(Path::new("/state")), &nothing),
            Some(PathBuf::from("/state/spool"))
        );
        assert_eq!(resolve_spool_dir_with(None, None, &nothing), None);
        assert_eq!(
            resolve_spool_dir_with(Some(Path::new("/cli")), Some(Path::new("/state")), &nothing),
            Some(PathBuf::from("/cli"))
        );
        assert_eq!(
            resolve_spool_dir_with(Some(Path::new("")), Some(Path::new("/state")), &nothing),
            Some(PathBuf::from("/state/spool")),
            "an empty command-line value is no value"
        );
        let named = |_: &str| Some(" /env-spool ".to_string());
        assert_eq!(
            resolve_spool_dir_with(None, Some(Path::new("/state")), &named),
            Some(PathBuf::from("/env-spool"))
        );
        assert_eq!(
            resolve_spool_dir_with(Some(Path::new("/cli")), None, &named),
            Some(PathBuf::from("/cli"))
        );
        let blank = |_: &str| Some("  ".to_string());
        assert_eq!(
            resolve_spool_dir_with(None, Some(Path::new("/state")), &blank),
            Some(PathBuf::from("/state/spool")),
            "a blank names no directory"
        );
        assert_eq!(resolve_spool_dir_with(None, None, &blank), None);
        assert_eq!(resolve_spool_max_events(None), DEFAULT_SPOOL_MAX_EVENTS);
        assert_eq!(resolve_spool_max_events(Some("12")), 12);
        assert_eq!(
            resolve_spool_max_events(Some("0")),
            DEFAULT_SPOOL_MAX_EVENTS
        );
        assert_eq!(resolve_spool_max_bytes(Some("1024")), 1024);
    }

    #[tokio::test]
    async fn outbox_persists_pending_receipts_across_restart() {
        let dir = std::env::temp_dir().join(format!(
            "berry-receipt-durability-{}-{}",
            std::process::id(),
            crate::turn::now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let spool1 = std::sync::Arc::new(Spool::open(&dir, 64, 1024 * 1024).unwrap());
        let outbox1 = Outbox::new(Some(spool1));
        let sent = outbox1
            .send_receipt_frame(
                "cmd_offline_1",
                r#"{"method":"runner.command.result"}"#.into(),
            )
            .await;
        assert!(!sent, "receipt while offline must buffer");
        drop(outbox1);

        // Reopen Spool & Outbox (simulating Runner process restart).
        let spool2 = std::sync::Arc::new(Spool::open(&dir, 64, 1024 * 1024).unwrap());
        let outbox2 = Outbox::new(Some(spool2));
        let (tx, mut rx) = tokio::sync::mpsc::channel(8);
        outbox2.attach(tx);
        outbox2.flush_receipt_frames().await;
        let received = rx.recv().await.expect("flushed persisted receipt");
        assert!(received.contains("runner.command.result"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
