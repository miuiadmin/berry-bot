//! Pure client state machine: [`ClientState`], [`SessionState`], and the
//! pure function [`apply_event`].
//!
//! `apply_event(state, event)` never performs I/O and never fails. It returns
//! the list of [`StateChange`]s describing what changed so an upper layer (UI,
//! FFI callback, notification channel) can update incrementally.
//!
//! # Rules
//!
//! * **Dedup**: an `eventId` already applied for the session is ignored
//!   (empty change list). The seen-id set is bounded (last
//!   [`MAX_SEEN_EVENT_IDS`] ids); older duplicates are still caught by the
//!   monotonic cursor check.
//! * **Cursor**: while `event.epoch == session.epoch`, an event with
//!   `seq <= cursor.seq` is treated as already processed and ignored. A newer
//!   epoch (`event.epoch > session.epoch`) resets the payload-derived
//!   (volatile) state of the session and re-seats the cursor. Events carrying
//!   a lower epoch are stale and ignored. A seq jump (`seq > cursor.seq + 1`)
//!   is applied, advances the cursor, and flags `needs_resync` with a
//!   `seq_gap` reason. Events without `epoch` / `seq` (producer-shaped) are
//!   applied without moving the cursor.
//! * **Streams**: `snapshot` is authoritative (overwrites when `revision` is
//!   not lower than the buffered one); `delta` must arrive with
//!   `offset == accumulated length` (counted in Unicode scalar values), else
//!   the buffer keeps its text, marks `needs_resync`, and the session is
//!   flagged for resync. `settled` finalizes the message, removes the stream
//!   (and `supersedesStreamId` when present).
//! * **Unknown payloads** (`BerryEventPayload::Unknown`) are ignored, but the
//!   cursor still advances.
//! * **Origin `replay`**: replayed events are applied to state like live ones
//!   (state reconstruction is idempotent); the "replay does not drive live
//!   reminders" rule is a hub/broadcast concern and is not enforced here.

use std::collections::{HashMap, HashSet, VecDeque};

use berry_domain::SessionStatusState;
use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, CommandRunRecord, ErrorRecord,
    EventCursor, GoalRecord, GoalStatus, Origin, PermissionRequestRecord, PlanRecord,
    QuestionRecord, SessionCatalogRecord, SessionConfigRecord, StreamKind, StreamRef,
    SubagentRecord, ToolCallRecord, ToolStatus, UsageRecord, WorkflowRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Maximum number of recently applied `eventId`s remembered per session.
pub const MAX_SEEN_EVENT_IDS: usize = 4096;

/// Current wall-clock time in milliseconds since the Unix epoch.
///
/// `wasm32-unknown-unknown` has no system clock (`SystemTime::now` panics
/// there), so on that target this returns `0` ("unknown"). The wasm binding
/// passes JavaScript wall-clock time explicitly via
/// [`append_local_user_message_at`].
pub fn now_ms() -> i64 {
    #[cfg(target_arch = "wasm32")]
    {
        // The page's own clock (milliseconds since the Unix epoch).
        js_sys::Date::now() as i64
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

fn ts_opt(timestamp: i64) -> Option<i64> {
    if timestamp == 0 {
        None
    } else {
        Some(timestamp)
    }
}

fn char_len(s: &str) -> u64 {
    s.chars().count() as u64
}

fn resolve_turn_id(event: &BerryEvent) -> String {
    event
        .turn_id
        .clone()
        .or_else(|| event.source.native_turn_id.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("turn_{}", event.event_id))
}

// ---------------------------------------------------------------------------
// Connection state
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionStatus {
    #[default]
    Disconnected,
    Connecting,
    Connected,
    Reconnecting,
    Error,
}

/// Connection-level state tracked alongside the per-session state.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionState {
    #[serde(default)]
    pub status: ConnectionStatus,
    #[serde(default)]
    pub hub_version: Option<String>,
    #[serde(default)]
    pub protocol_version: Option<u16>,
    #[serde(default)]
    pub api_version: Option<u16>,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub last_connected_at: Option<i64>,
    #[serde(default)]
    pub reconnect_attempt: u32,
}

impl Default for ConnectionState {
    fn default() -> Self {
        Self {
            status: ConnectionStatus::Disconnected,
            hub_version: None,
            protocol_version: None,
            api_version: None,
            last_error: None,
            last_connected_at: None,
            reconnect_attempt: 0,
        }
    }
}

/// Root client state: every known session plus the connection snapshot.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientState {
    #[serde(default)]
    pub sessions: HashMap<String, SessionState>,
    #[serde(default)]
    pub connection: ConnectionState,
}

impl ClientState {
    pub fn session(&self, session_id: &str) -> Option<&SessionState> {
        self.sessions.get(session_id)
    }

    pub fn session_mut(&mut self, session_id: &str) -> Option<&mut SessionState> {
        self.sessions.get_mut(session_id)
    }

    /// Rebuild every session's derived status sidecar after loading state
    /// from storage (`status_state` is derived, not serialized).
    pub fn rebuild_derived_status(&mut self) {
        for session in self.sessions.values_mut() {
            // Native persisted state already carries the serialized sidecar;
            // only rebuild entries that were not persisted (wasm skips it).
            if session.status_state.session_id.is_none() {
                session.rebuild_status_state();
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Timeline / streams / turns
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MessageRole {
    User,
    #[default]
    Assistant,
    System,
}

impl MessageRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            MessageRole::User => "user",
            MessageRole::Assistant => "assistant",
            MessageRole::System => "system",
        }
    }
}

/// Message timeline item kind. Assistant "thinking" blocks are stored in the
/// same `messages` timeline as normal assistant text, distinguished by this
/// `kind`, so the UI can render them in place (collapsible reasoning) without
/// merging a second list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MessageKind {
    #[default]
    Message,
    Thinking,
}

impl MessageKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            MessageKind::Message => "message",
            MessageKind::Thinking => "thinking",
        }
    }
}

/// One finalized timeline item (settled message, settled thinking block, or a
/// locally-known user message).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TimelineMessage {
    /// `itemId` from `*.settled` (fallback: stream id / local message id).
    pub id: String,
    #[serde(default)]
    pub role: MessageRole,
    #[serde(default)]
    pub kind: MessageKind,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub seq: Option<i64>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub stream_id: Option<String>,
    #[serde(default)]
    pub local_id: Option<String>,
    /// `origin` of the settled event: `replay` messages (e.g. copied into a
    /// fork) never replace a live message that reuses the same item id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<Origin>,
}

/// In-flight streaming text / reasoning buffer, keyed by `streamId`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamBuffer {
    pub stream_id: String,
    pub kind: StreamKind,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub revision: u64,
    /// Last validated stream offset: the length of the whole stream up to
    /// the end of `text`, even when the buffer began mid-stream and `text`
    /// holds only its tail.
    #[serde(default)]
    pub offset: u64,
    #[serde(default)]
    pub item_id: Option<String>,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// True when a delta arrived with an unexpected offset and the stream
    /// needs a snapshot / resync.
    #[serde(default)]
    pub needs_resync: bool,
    #[serde(default)]
    pub seq: Option<i64>,
}

impl StreamBuffer {
    pub(crate) fn new(
        stream_id: &str,
        kind: StreamKind,
        turn_id: Option<String>,
        seq: Option<i64>,
    ) -> Self {
        Self {
            stream_id: stream_id.to_string(),
            kind,
            text: String::new(),
            revision: 0,
            offset: 0,
            item_id: None,
            turn_id,
            needs_resync: false,
            seq,
        }
    }
}

/// One turn: the active turn while running, or an ended turn kept in
/// `SessionState::turns`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TurnState {
    pub turn_id: String,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub stop_reason: Option<String>,
    #[serde(default)]
    pub num_turns: Option<u32>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub attempt: Option<u32>,
    #[serde(default)]
    pub started_modes: Option<Value>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
}

impl TurnState {
    pub fn new(turn_id: impl Into<String>) -> Self {
        Self {
            turn_id: turn_id.into(),
            started_at: None,
            ended_at: None,
            outcome: None,
            stop_reason: None,
            num_turns: None,
            duration_ms: None,
            error: None,
            trigger: None,
            model: None,
            attempt: None,
            started_modes: None,
            status: None,
            data: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionModeInfo {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
    #[serde(default)]
    pub interaction_mode: Option<String>,
}

// ---------------------------------------------------------------------------
// Permissions / questions / notices / errors / compaction / prompts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionResolution {
    Resolved,
    Cancelled,
}

/// Outcome record kept after a permission request leaves the pending map.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPermission {
    pub request_id: String,
    pub resolution: PermissionResolution,
    #[serde(default)]
    pub option_id: Option<String>,
    #[serde(default)]
    pub outcome: Option<String>,
    #[serde(default)]
    pub resolved_by: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionResolution {
    Resolved,
    Cancelled,
}

/// Outcome record kept after a question leaves the pending map.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedQuestion {
    pub request_id: String,
    pub resolution: QuestionResolution,
    #[serde(default)]
    pub answers: Option<Value>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeItem {
    pub id: String,
    #[serde(default)]
    pub severity: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub data: Option<Value>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
    #[serde(default)]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorRetryInfo {
    #[serde(default)]
    pub error_id: Option<String>,
    #[serde(default)]
    pub attempt: Option<u32>,
    #[serde(default)]
    pub max_attempts: Option<u32>,
    #[serde(default)]
    pub retry_after_ms: Option<i64>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
}

/// An error occurrence with its lifecycle (resolved flag + latest retry).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorEntry {
    pub error: ErrorRecord,
    #[serde(default)]
    pub resolved: bool,
    #[serde(default)]
    pub retry: Option<ErrorRetryInfo>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompactionItem {
    /// Stable key: `compactionId` when supplied, else derived from event id.
    pub id: String,
    #[serde(default)]
    pub compaction_id: Option<String>,
    /// `started` | `summary` | `completed` | `failed`
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub trigger: Option<String>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub tokens_before: Option<i64>,
    #[serde(default)]
    pub tokens_after: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub completed_at: Option<i64>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GoalCommandInfo {
    pub action: String,
    #[serde(default)]
    pub objective: Option<String>,
    #[serde(default)]
    pub executed_locally: Option<bool>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageArtifact {
    pub image_id: String,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub mime_type: Option<String>,
    #[serde(default)]
    pub source: Option<Value>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffArtifact {
    #[serde(default)]
    pub call_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub diff: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileArtifact {
    pub file_id: String,
    pub filename: String,
    pub mime_type: String,
    pub size: i64,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub call_id: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub turn_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PromptStatus {
    Queued,
    Consumed,
    Steered,
    Cancelled,
    Requeued,
    Indeterminate,
    DeliveryVerified,
}

impl PromptStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            PromptStatus::Queued => "queued",
            PromptStatus::Consumed => "consumed",
            PromptStatus::Steered => "steered",
            PromptStatus::Cancelled => "cancelled",
            PromptStatus::Requeued => "requeued",
            PromptStatus::Indeterminate => "indeterminate",
            PromptStatus::DeliveryVerified => "delivery_verified",
        }
    }

    /// Parse the snake_case wire status string (e.g. the hub snapshot
    /// projection's `prompts[].status`). Returns `None` for unknown values.
    pub fn from_wire(value: &str) -> Option<Self> {
        match value {
            "queued" => Some(PromptStatus::Queued),
            "consumed" => Some(PromptStatus::Consumed),
            "steered" => Some(PromptStatus::Steered),
            "cancelled" => Some(PromptStatus::Cancelled),
            "requeued" => Some(PromptStatus::Requeued),
            "indeterminate" => Some(PromptStatus::Indeterminate),
            "delivery_verified" => Some(PromptStatus::DeliveryVerified),
            _ => None,
        }
    }
}

/// Optimistic delivery state for a user prompt, keyed by `clientMessageId`
/// (or `localId` when only that is present).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptState {
    pub key: String,
    #[serde(default)]
    pub client_message_id: Option<String>,
    #[serde(default)]
    pub local_id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    pub status: PromptStatus,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub verdict: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptWaitState {
    #[serde(default)]
    pub waiting: bool,
    #[serde(default)]
    pub reason: Option<berry_protocol::PromptWaitReason>,
    /// Epoch ms when the oldest queued prompt arrived.
    #[serde(default)]
    pub since: Option<i64>,
    #[serde(default)]
    pub turn_started_at: Option<i64>,
    #[serde(default)]
    pub last_progress_at: Option<i64>,
    #[serde(default)]
    pub attempts: Option<u32>,
    #[serde(default)]
    pub machine_busy: Option<u32>,
    #[serde(default)]
    pub machine_capacity: Option<u32>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub timestamp: Option<i64>,
    #[serde(default)]
    pub seq: Option<i64>,
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

/// Everything the client knows about one session.
///
/// All fields are `serde`-serializable so the whole state can be persisted by
/// a [`crate::storage::ClientStorage`] or snapshotted across FFI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[derive(Default)]
pub struct SessionState {
    pub session_id: String,
    #[serde(default)]
    pub epoch: i64,
    /// Cursor of the last applied hub event: `(epoch, seq)`, exclusive
    /// `after` when resubscribing.
    #[serde(default)]
    pub cursor: Option<EventCursor>,
    #[serde(default)]
    pub last_seq: i64,
    #[serde(default)]
    pub seen_event_ids: HashSet<String>,
    /// Insertion order of `seen_event_ids` for bounded eviction.
    #[serde(default)]
    pub seen_order: VecDeque<String>,

    // session metadata (events `session.*`)
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub mode: Option<SessionModeInfo>,
    #[serde(default)]
    pub config: Option<SessionConfigRecord>,
    #[serde(default)]
    pub catalog: Option<SessionCatalogRecord>,
    #[serde(default)]
    pub commands: Vec<CommandRunRecord>,

    // turns
    #[serde(default)]
    pub active_turn: Option<TurnState>,
    #[serde(default)]
    pub turns: Vec<TurnState>,

    // timeline
    #[serde(default)]
    pub messages: Vec<TimelineMessage>,
    #[serde(default)]
    pub streams: HashMap<String, StreamBuffer>,

    // tools
    #[serde(default)]
    pub tools: HashMap<String, ToolCallRecord>,
    #[serde(default)]
    pub tools_order: Vec<String>,

    // permissions / questions
    #[serde(default)]
    pub permissions: HashMap<String, PermissionRequestRecord>,
    #[serde(default)]
    pub resolved_permissions: Vec<ResolvedPermission>,
    #[serde(default)]
    pub questions: HashMap<String, QuestionRecord>,
    #[serde(default)]
    pub resolved_questions: Vec<ResolvedQuestion>,

    // plan / goal
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    #[serde(default)]
    pub goal_commands: Vec<GoalCommandInfo>,

    /// Derived unified session status (sidecar projection; W5-6).
    /// Serialized on native; skipped on wasm to stay inside the D10 gzip
    /// budget and rebuilt from the stored fields after load.
    #[cfg_attr(target_arch = "wasm32", serde(skip))]
    #[serde(default)]
    pub status_state: SessionStatusState,

    // workflows / background / subagents
    #[serde(default)]
    pub workflows: HashMap<String, WorkflowRecord>,
    #[serde(default)]
    pub background: HashMap<String, BackgroundTaskRecord>,
    #[serde(default)]
    pub subagents: HashMap<String, SubagentRecord>,

    // usage
    #[serde(default)]
    pub usage: Option<UsageRecord>,
    #[serde(default)]
    pub usage_round_summaries: Vec<Value>,
    #[serde(default)]
    pub rate_limit: Option<Value>,

    // errors / notices / compaction / artifacts
    #[serde(default)]
    pub errors: Vec<ErrorEntry>,
    #[serde(default)]
    pub last_error_retry: Option<ErrorRetryInfo>,
    #[serde(default)]
    pub notices: Vec<NoticeItem>,
    #[serde(default)]
    pub compactions: Vec<CompactionItem>,
    #[serde(default)]
    pub images: Vec<ImageArtifact>,
    #[serde(default)]
    pub diffs: Vec<DiffArtifact>,
    #[serde(default)]
    pub files: Vec<FileArtifact>,

    // prompt delivery / queue wait
    #[serde(default)]
    pub prompts: HashMap<String, PromptState>,
    #[serde(default)]
    pub waiting: Option<PromptWaitState>,

    // resync control
    #[serde(default)]
    pub needs_resync: bool,
    #[serde(default)]
    pub resync_reason: Option<String>,
}

impl SessionState {
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            ..Self::default()
        }
    }

    fn record_seen(&mut self, event_id: &str) {
        if self.seen_event_ids.insert(event_id.to_string()) {
            self.seen_order.push_back(event_id.to_string());
            while self.seen_order.len() > MAX_SEEN_EVENT_IDS {
                if let Some(old) = self.seen_order.pop_front() {
                    self.seen_event_ids.remove(&old);
                }
            }
        }
    }

    fn mark_needs_resync(&mut self, reason: String) {
        self.needs_resync = true;
        self.resync_reason = Some(reason);
    }

    /// Clear everything derived from the event log (used on epoch change and
    /// on resync reset). Session metadata (`title`, `state`, `mode`) is kept.
    fn reset_volatile(&mut self) {
        self.seen_event_ids.clear();
        self.seen_order.clear();
        self.status_state = SessionStatusState::new();
        self.active_turn = None;
        self.turns.clear();
        self.messages.clear();
        self.streams.clear();
        self.tools.clear();
        self.tools_order.clear();
        self.permissions.clear();
        self.resolved_permissions.clear();
        self.questions.clear();
        self.resolved_questions.clear();
        self.plan = None;
        self.goal = None;
        self.goal_commands.clear();
        self.workflows.clear();
        self.background.clear();
        self.subagents.clear();
        self.usage = None;
        self.usage_round_summaries.clear();
        self.rate_limit = None;
        self.errors.clear();
        self.last_error_retry = None;
        self.notices.clear();
        self.compactions.clear();
        self.images.clear();
        self.diffs.clear();
        self.files.clear();
        self.prompts.clear();
        self.commands.clear();
        self.waiting = None;
    }

    /// Clear all derived state and mark the session as needing a resync
    /// snapshot. The cursor/epoch reset so a fresh snapshot can re-seat them.
    pub fn reset_for_resync(&mut self, reason: &str) {
        self.reset_volatile();
        self.epoch = 0;
        self.cursor = None;
        self.last_seq = 0;
        self.needs_resync = true;
        self.resync_reason = Some(reason.to_string());
    }

    /// Re-seat the session's cursor/epoch/last sequence at an authoritative
    /// snapshot position (e.g. the `cursor` of
    /// `GET /api/v1/sessions/:id/snapshot`) and clear `needs_resync` /
    /// `resync_reason`.
    ///
    /// `last_seq` never moves backwards: when `cursor.epoch` matches the
    /// current epoch it keeps `max(last_seq, cursor.seq)`, and when the epoch
    /// changes it is reset to `cursor.seq`. Used by
    /// [`crate::BerryClient::sync_from_snapshot`] both after applying
    /// `recentEvents` and when `recentEvents` is empty.
    pub fn set_cursor(&mut self, cursor: EventCursor) {
        if cursor.epoch != self.epoch {
            self.last_seq = 0;
        }
        self.epoch = cursor.epoch;
        self.cursor = Some(cursor);
        if cursor.seq > self.last_seq {
            self.last_seq = cursor.seq;
        }
        self.needs_resync = false;
        self.resync_reason = None;
    }

    /// Apply one event. Pure and infallible; returns the ordered list of
    /// state changes (empty when the event was a duplicate or ignored).
    pub fn apply(&mut self, event: &BerryEvent) -> Vec<StateChange> {
        if self.seen_event_ids.contains(&event.event_id) {
            return Vec::new();
        }
        let mut changes = Vec::new();
        match (event.epoch, event.seq) {
            (Some(epoch), _) if epoch < self.epoch => return Vec::new(),
            (Some(epoch), _) if epoch > self.epoch => {
                self.reset_volatile();
                self.epoch = epoch;
                self.cursor = event.seq.map(|seq| EventCursor::new(epoch, seq));
                self.last_seq = event.seq.unwrap_or(0);
                self.needs_resync = false;
                self.resync_reason = None;
                changes.push(StateChange::SessionReset {
                    session_id: self.session_id.clone(),
                    epoch,
                });
            }
            (Some(epoch), Some(seq)) => {
                if let Some(cursor) = self.cursor
                    && cursor.epoch == epoch
                {
                    if seq <= cursor.seq {
                        return Vec::new();
                    }
                    if seq > cursor.seq + 1 {
                        let reason = format!("seq_gap:{}->{}", cursor.seq, seq);
                        self.mark_needs_resync(reason.clone());
                        changes.push(StateChange::NeedsResync {
                            session_id: self.session_id.clone(),
                            reason,
                        });
                    }
                }
                self.cursor = Some(EventCursor::new(epoch, seq));
                if seq > self.last_seq {
                    self.last_seq = seq;
                }
            }
            (Some(_), None) => {}
            (None, Some(seq)) => {
                if let Some(cursor) = self.cursor {
                    if seq <= cursor.seq {
                        return Vec::new();
                    }
                    if seq > cursor.seq + 1 {
                        let reason = format!("seq_gap:{}->{}", cursor.seq, seq);
                        self.mark_needs_resync(reason.clone());
                        changes.push(StateChange::NeedsResync {
                            session_id: self.session_id.clone(),
                            reason,
                        });
                    }
                }
                let epoch = self.epoch;
                self.cursor = Some(EventCursor::new(epoch, seq));
                if seq > self.last_seq {
                    self.last_seq = seq;
                }
            }
            (None, None) => {}
        }

        self.record_seen(&event.event_id);
        self.status_state.apply_event(event);
        self.apply_payload(event, &mut changes);
        changes
    }
}

mod apply;
mod helpers;
pub use helpers::*;
