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

use berry_protocol::{
    BackgroundTaskRecord, BerryEvent, BerryEventPayload, CommandRunRecord, ErrorRecord,
    EventCursor, GoalRecord, GoalStatus, Origin, PermissionRequestRecord, PlanRecord,
    QuestionRecord, SessionCatalogRecord, SessionConfigRecord, StreamKind, StreamRef,
    SubagentRecord, ToolCallRecord, ToolKind, ToolStatus, UsageRecord, WorkflowRecord,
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
        0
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

fn is_terminal_tool_status(status: ToolStatus) -> bool {
    matches!(
        status,
        ToolStatus::Completed | ToolStatus::Failed | ToolStatus::Cancelled
    )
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
    pub reason: Option<String>,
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
        self.apply_payload(event, &mut changes);
        changes
    }

    fn apply_payload(&mut self, event: &BerryEvent, changes: &mut Vec<StateChange>) {
        use BerryEventPayload::*;
        match &event.payload {
            // ---- session metadata ---------------------------------------
            SessionStateChanged { state } => {
                self.state = Some(state.clone());
                changes.push(StateChange::SessionStateChanged {
                    session_id: self.session_id.clone(),
                    state: state.clone(),
                });
            }
            SessionModeChanged {
                mode,
                permission_mode,
                interaction_mode,
            } => {
                let info = self.mode.get_or_insert_with(SessionModeInfo::default);
                if mode.is_some() {
                    info.mode = mode.clone();
                }
                if permission_mode.is_some() {
                    info.permission_mode = permission_mode.clone();
                }
                if interaction_mode.is_some() {
                    info.interaction_mode = interaction_mode.clone();
                }
                changes.push(StateChange::SessionModeChanged {
                    session_id: self.session_id.clone(),
                    mode: mode.clone(),
                    permission_mode: permission_mode.clone(),
                    interaction_mode: interaction_mode.clone(),
                });
            }
            SessionConfigChanged { config } => {
                let snapshot = self.config.get_or_insert_default();
                snapshot.merge_from(config);
                let info = self.mode.get_or_insert_with(SessionModeInfo::default);
                if let Some(permission) = config.permission_mode.as_ref() {
                    info.permission_mode = Some(permission.clone());
                }
                if let Some(interaction) = config.interaction_mode.as_ref() {
                    info.interaction_mode = Some(interaction.clone());
                }
                changes.push(StateChange::SessionConfigChanged {
                    session_id: self.session_id.clone(),
                    config: config.clone(),
                });
            }
            SessionCommandsChanged { catalog } => {
                self.catalog = Some(catalog.clone());
                changes.push(StateChange::SessionCommandsChanged {
                    session_id: self.session_id.clone(),
                });
            }
            CommandStarted {
                command_id,
                name,
                args,
                source,
            } => {
                upsert_command_run(
                    &mut self.commands,
                    CommandRunRecord {
                        command_id: command_id.clone(),
                        name: Some(name.clone()),
                        args: args.clone(),
                        source: source.clone(),
                        outcome: Some("running".to_string()),
                        started_at: ts_opt(event.timestamp),
                        timestamp: ts_opt(event.timestamp),
                        seq: event.seq,
                        ..Default::default()
                    },
                );
                changes.push(StateChange::CommandUpdated {
                    session_id: self.session_id.clone(),
                    command_id: command_id.clone(),
                });
            }
            CommandCompleted {
                command_id,
                name,
                outcome,
                output,
                source_event_seq,
            } => {
                let mut record = self
                    .commands
                    .iter()
                    .find(|item| item.command_id == *command_id)
                    .cloned()
                    .unwrap_or_else(|| CommandRunRecord {
                        command_id: command_id.clone(),
                        ..Default::default()
                    });
                if record.name.is_none() {
                    record.name = name.clone();
                }
                record.outcome = Some(outcome.clone());
                if output.is_some() {
                    record.output = output.clone();
                }
                if source_event_seq.is_some() {
                    record.source_event_seq = *source_event_seq;
                }
                record.completed_at = ts_opt(event.timestamp);
                record.timestamp = ts_opt(event.timestamp);
                record.seq = event.seq;
                upsert_command_run(&mut self.commands, record);
                changes.push(StateChange::CommandUpdated {
                    session_id: self.session_id.clone(),
                    command_id: command_id.clone(),
                });
            }
            SessionTitleChanged { title } => {
                self.title = Some(title.clone());
                changes.push(StateChange::SessionTitleChanged {
                    session_id: self.session_id.clone(),
                    title: title.clone(),
                });
            }

            // ---- messages / thinking ------------------------------------
            MessageSnapshot {
                stream,
                offset,
                revision,
                text,
                item_id,
                live: _,
            } => {
                self.apply_stream_snapshot(
                    event,
                    stream,
                    *offset,
                    *revision,
                    text,
                    item_id.as_ref(),
                    changes,
                );
            }
            MessageDelta {
                stream,
                offset,
                delta,
                revision,
            } => {
                self.apply_stream_delta(event, stream, *offset, delta, *revision, changes);
            }
            MessageSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                self.apply_stream_settled(
                    event,
                    MessageKind::Message,
                    stream,
                    item_id.as_ref(),
                    final_text,
                    supersedes_stream_id.as_ref(),
                    changes,
                );
            }
            ThinkingSnapshot {
                stream,
                offset,
                revision,
                text,
                item_id,
                live: _,
            } => {
                self.apply_stream_snapshot(
                    event,
                    stream,
                    *offset,
                    *revision,
                    text,
                    item_id.as_ref(),
                    changes,
                );
            }
            ThinkingDelta {
                stream,
                offset,
                delta,
                revision,
            } => {
                self.apply_stream_delta(event, stream, *offset, delta, *revision, changes);
            }
            ThinkingSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                self.apply_stream_settled(
                    event,
                    MessageKind::Thinking,
                    stream,
                    item_id.as_ref(),
                    final_text,
                    supersedes_stream_id.as_ref(),
                    changes,
                );
            }

            // ---- tools ---------------------------------------------------
            ToolStarted { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::InProgress), changes)
            }
            ToolUpdated { tool } => self.apply_tool_record(event, tool, None, changes),
            ToolOutput { tool } => self.apply_tool_record(event, tool, None, changes),
            ToolDiff { tool } => self.apply_tool_record(event, tool, None, changes),
            ToolCompleted { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::Completed), changes)
            }
            ToolFailed { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::Failed), changes)
            }
            ToolCancelled { tool } => {
                self.apply_tool_record(event, tool, Some(ToolStatus::Cancelled), changes)
            }

            // ---- permissions --------------------------------------------
            PermissionRequested { request } => {
                self.permissions
                    .insert(request.request_id.clone(), request.clone());
                changes.push(StateChange::PermissionRequested {
                    session_id: self.session_id.clone(),
                    request_id: request.request_id.clone(),
                });
            }
            PermissionResolved {
                request_id,
                option_id,
                outcome,
                resolved_by,
            } => {
                self.permissions.remove(request_id);
                self.upsert_resolved_permission(ResolvedPermission {
                    request_id: request_id.clone(),
                    resolution: PermissionResolution::Resolved,
                    option_id: option_id.clone(),
                    outcome: Some(outcome.clone()),
                    resolved_by: resolved_by.clone(),
                    reason: None,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::PermissionResolved {
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                    outcome: outcome.clone(),
                });
            }
            PermissionCancelled { request_id, reason } => {
                self.permissions.remove(request_id);
                self.upsert_resolved_permission(ResolvedPermission {
                    request_id: request_id.clone(),
                    resolution: PermissionResolution::Cancelled,
                    option_id: None,
                    outcome: None,
                    resolved_by: None,
                    reason: reason.clone(),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::PermissionCancelled {
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- questions ----------------------------------------------
            QuestionRequested { question } => {
                self.questions
                    .insert(question.request_id.clone(), question.clone());
                changes.push(StateChange::QuestionRequested {
                    session_id: self.session_id.clone(),
                    request_id: question.request_id.clone(),
                });
            }
            QuestionResolved {
                request_id,
                answers,
            } => {
                self.questions.remove(request_id);
                self.upsert_resolved_question(ResolvedQuestion {
                    request_id: request_id.clone(),
                    resolution: QuestionResolution::Resolved,
                    answers: answers.clone(),
                    reason: None,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::QuestionResolved {
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                });
            }
            QuestionCancelled { request_id, reason } => {
                self.questions.remove(request_id);
                self.upsert_resolved_question(ResolvedQuestion {
                    request_id: request_id.clone(),
                    resolution: QuestionResolution::Cancelled,
                    answers: None,
                    reason: reason.clone(),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::QuestionCancelled {
                    session_id: self.session_id.clone(),
                    request_id: request_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- plan ----------------------------------------------------
            PlanUpdated { plan } => {
                self.plan = Some(plan.clone());
                changes.push(StateChange::PlanChanged {
                    session_id: self.session_id.clone(),
                    plan_id: plan.plan_id.clone(),
                });
            }
            PlanRemoved { plan_id } => {
                let matches = match &self.plan {
                    Some(current) => plan_id.is_empty() || current.plan_id == *plan_id,
                    None => true,
                };
                if matches {
                    self.plan = None;
                    changes.push(StateChange::PlanRemoved {
                        session_id: self.session_id.clone(),
                        plan_id: plan_id.clone(),
                    });
                }
            }

            // ---- goal ----------------------------------------------------
            GoalUpdated { goal } => {
                self.goal = Some(goal.clone());
                changes.push(StateChange::GoalChanged {
                    session_id: self.session_id.clone(),
                    goal_id: goal.goal_id.clone(),
                    status: goal.status,
                });
            }
            GoalCleared { goal_id, reason } => {
                let stale = match (&self.goal, goal_id) {
                    (Some(current), Some(id)) if !id.is_empty() => current.goal_id != *id,
                    _ => false,
                };
                if !stale {
                    self.goal = None;
                    changes.push(StateChange::GoalCleared {
                        session_id: self.session_id.clone(),
                        goal_id: goal_id.clone(),
                        reason: reason.clone(),
                    });
                }
            }
            GoalCommand {
                action,
                objective,
                executed_locally,
            } => {
                self.goal_commands.push(GoalCommandInfo {
                    action: action.clone(),
                    objective: objective.clone(),
                    executed_locally: *executed_locally,
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::GoalCommand {
                    session_id: self.session_id.clone(),
                    action: action.clone(),
                });
            }

            // ---- workflows ----------------------------------------------
            WorkflowStarted { workflow } => {
                self.apply_workflow(event, workflow, "running", changes)
            }
            WorkflowUpdated { workflow } => self.apply_workflow(event, workflow, "", changes),
            WorkflowBackgrounded { workflow } => {
                self.apply_workflow(event, workflow, "backgrounded", changes)
            }
            WorkflowCompleted { workflow } => {
                self.apply_workflow(event, workflow, "completed", changes)
            }
            WorkflowFailed { workflow } => self.apply_workflow(event, workflow, "failed", changes),
            WorkflowCancelled { workflow } => {
                self.apply_workflow(event, workflow, "cancelled", changes)
            }
            WorkflowRemoved { workflow_id } => {
                self.workflows.remove(workflow_id);
                changes.push(StateChange::WorkflowRemoved {
                    session_id: self.session_id.clone(),
                    workflow_id: workflow_id.clone(),
                });
            }

            // ---- background tasks ---------------------------------------
            BackgroundStarted { task } => {
                self.apply_background(event, task, Some("running"), false, changes)
            }
            BackgroundUpdated { task } => self.apply_background(event, task, None, false, changes),
            BackgroundFinished { task } => {
                let implied = if task.exit_code.map(|code| code != 0).unwrap_or(false) {
                    "failed"
                } else {
                    "completed"
                };
                self.apply_background(event, task, Some(implied), false, changes)
            }
            BackgroundAttention { task } => {
                self.apply_background(event, task, Some("waiting"), true, changes)
            }
            BackgroundSnapshot { tasks } => {
                self.background.clear();
                for task in tasks {
                    self.background.insert(task.task_id.clone(), task.clone());
                }
                changes.push(StateChange::BackgroundSnapshot {
                    session_id: self.session_id.clone(),
                    count: tasks.len(),
                });
            }
            BackgroundLost { task_id, reason } => {
                self.background.remove(task_id);
                changes.push(StateChange::BackgroundLost {
                    session_id: self.session_id.clone(),
                    task_id: task_id.clone(),
                    reason: reason.clone(),
                });
            }

            // ---- subagents ----------------------------------------------
            SubagentStarted { subagent } => {
                self.apply_subagent(event, subagent, "running", changes)
            }
            SubagentUpdated { subagent } => self.apply_subagent(event, subagent, "", changes),
            SubagentCompleted { subagent } => {
                self.apply_subagent(event, subagent, "completed", changes)
            }
            SubagentFailed { subagent } => self.apply_subagent(event, subagent, "failed", changes),
            SubagentCancelled { subagent } => {
                self.apply_subagent(event, subagent, "cancelled", changes)
            }

            // ---- usage ---------------------------------------------------
            UsageUpdated { usage } => {
                self.usage = Some(usage.clone());
                changes.push(StateChange::UsageChanged {
                    session_id: self.session_id.clone(),
                });
            }
            UsageThinking {
                tokens,
                delta: _,
                model,
            } => {
                let usage = self.usage.get_or_insert_with(UsageRecord::default);
                usage.thought_tokens = Some(*tokens);
                if usage.model.is_none() && model.is_some() {
                    usage.model = model.clone();
                }
                changes.push(StateChange::UsageChanged {
                    session_id: self.session_id.clone(),
                });
            }
            UsageRoundSummary { summary } => {
                self.usage_round_summaries.push(summary.clone());
                changes.push(StateChange::UsageRoundSummary {
                    session_id: self.session_id.clone(),
                    summary: summary.clone(),
                });
            }
            UsageRateLimit { info } => {
                self.rate_limit = Some(info.clone());
                changes.push(StateChange::RateLimitChanged {
                    session_id: self.session_id.clone(),
                    info: info.clone(),
                });
            }

            // ---- errors / notices ----------------------------------------
            ErrorOccurred { error } => {
                self.upsert_error_entry(error, event);
                changes.push(StateChange::ErrorOccurred {
                    session_id: self.session_id.clone(),
                    error_id: error.id.clone(),
                    kind: error.kind.clone(),
                    message: error.message.clone(),
                });
            }
            ErrorRetry {
                error,
                attempt,
                max_attempts,
                retry_after_ms,
            } => {
                self.apply_error_retry(
                    event,
                    error.as_ref(),
                    *attempt,
                    *max_attempts,
                    *retry_after_ms,
                    changes,
                );
            }
            ErrorResolved { error_id } => {
                match error_id {
                    Some(id) => {
                        for entry in &mut self.errors {
                            if entry.error.id == *id {
                                entry.resolved = true;
                            }
                        }
                    }
                    None => {
                        for entry in &mut self.errors {
                            entry.resolved = true;
                        }
                        self.last_error_retry = None;
                    }
                }
                changes.push(StateChange::ErrorResolved {
                    session_id: self.session_id.clone(),
                    error_id: error_id.clone(),
                });
            }
            Notice {
                severity,
                title,
                description,
                message,
                code,
                source,
                data,
                // A line kept in the conversation is a row of the page, which
                // the shells read from the timeline; nothing to hold here.
                in_transcript: _,
            } => {
                let item = NoticeItem {
                    id: event.event_id.clone(),
                    severity: severity.clone(),
                    title: title.clone(),
                    description: description.clone(),
                    message: message.clone(),
                    code: code.clone(),
                    source: source.clone(),
                    data: data.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                    seq: event.seq,
                };
                self.notices.push(item.clone());
                changes.push(StateChange::Notice {
                    session_id: self.session_id.clone(),
                    notice: item,
                });
            }

            // ---- context compaction --------------------------------------
            CompactionStarted {
                compaction_id,
                trigger,
                tokens_before,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "started".to_string();
                if trigger.is_some() {
                    item.trigger = trigger.clone();
                }
                if tokens_before.is_some() {
                    item.tokens_before = *tokens_before;
                }
                if item.started_at.is_none() {
                    item.started_at = ts_opt(event.timestamp);
                }
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
                    status,
                });
            }
            CompactionSummary {
                compaction_id,
                summary,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "summary".to_string();
                item.summary = Some(summary.clone());
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
                    status,
                });
            }
            CompactionCompleted {
                compaction_id,
                tokens_before,
                tokens_after,
                trigger,
                duration_ms,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "completed".to_string();
                if tokens_before.is_some() {
                    item.tokens_before = *tokens_before;
                }
                if tokens_after.is_some() {
                    item.tokens_after = *tokens_after;
                }
                if trigger.is_some() {
                    item.trigger = trigger.clone();
                }
                if duration_ms.is_some() {
                    item.duration_ms = *duration_ms;
                }
                if item.completed_at.is_none() {
                    item.completed_at = ts_opt(event.timestamp);
                }
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
                    status,
                });
            }
            CompactionFailed {
                compaction_id,
                error,
            } => {
                let idx = self.compaction_slot(compaction_id.as_deref(), event);
                let item = &mut self.compactions[idx];
                if item.compaction_id.is_none() && compaction_id.is_some() {
                    item.compaction_id = compaction_id.clone();
                }
                item.status = "failed".to_string();
                item.error = Some(error.clone());
                if item.completed_at.is_none() {
                    item.completed_at = ts_opt(event.timestamp);
                }
                item.timestamp = ts_opt(event.timestamp);
                item.seq = event.seq;
                let cid = self.compactions[idx].compaction_id.clone();
                let status = self.compactions[idx].status.clone();
                changes.push(StateChange::CompactionChanged {
                    session_id: self.session_id.clone(),
                    compaction_id: cid,
                    status,
                });
            }

            // ---- artifacts ----------------------------------------------
            ArtifactImage {
                image_id,
                file_name,
                mime_type,
                source,
                path,
                status,
            } => {
                self.images.push(ImageArtifact {
                    image_id: image_id.clone(),
                    file_name: file_name.clone(),
                    mime_type: mime_type.clone(),
                    source: source.clone(),
                    path: path.clone(),
                    status: status.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                changes.push(StateChange::ArtifactImage {
                    session_id: self.session_id.clone(),
                    image_id: image_id.clone(),
                });
            }
            ArtifactDiff {
                call_id,
                path,
                diff,
            } => {
                self.diffs.push(DiffArtifact {
                    call_id: call_id.clone(),
                    path: path.clone(),
                    diff: diff.clone(),
                    timestamp: ts_opt(event.timestamp),
                    turn_id: event.turn_id.clone(),
                });
                changes.push(StateChange::ArtifactDiff {
                    session_id: self.session_id.clone(),
                    call_id: call_id.clone(),
                    path: path.clone(),
                });
            }

            // ---- prompt delivery / queue --------------------------------
            PromptQueued {
                client_message_id,
                local_id,
                text,
            } => {
                self.upsert_prompt(
                    event,
                    client_message_id.as_deref(),
                    local_id.as_deref(),
                    PromptStatus::Queued,
                    text.as_deref(),
                    None,
                    None,
                    changes,
                );
                if let Some(text) = text {
                    let key = client_message_id.as_deref().or(local_id.as_deref());
                    if let Some(key) = key
                        && let Some((item_id, true)) =
                            self.ensure_user_message(key, text, ts_opt(event.timestamp))
                    {
                        changes.push(StateChange::UserMessage {
                            session_id: self.session_id.clone(),
                            item_id,
                            text: text.clone(),
                        });
                    }
                }
            }
            PromptConsumed {
                client_message_id,
                local_id,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Consumed,
                None,
                None,
                None,
                changes,
            ),
            PromptSteered {
                client_message_id,
                local_id,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Steered,
                None,
                None,
                None,
                changes,
            ),
            PromptCancelled {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Cancelled,
                None,
                reason.as_deref(),
                None,
                changes,
            ),
            PromptRequeued {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Requeued,
                None,
                reason.as_deref(),
                None,
                changes,
            ),
            PromptIndeterminate {
                client_message_id,
                local_id,
                reason,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::Indeterminate,
                None,
                reason.as_deref(),
                None,
                changes,
            ),
            PromptDeliveryVerified {
                client_message_id,
                local_id,
                verdict,
            } => self.upsert_prompt(
                event,
                client_message_id.as_deref(),
                local_id.as_deref(),
                PromptStatus::DeliveryVerified,
                None,
                None,
                verdict.as_deref(),
                changes,
            ),
            SessionTasksChanged { .. } => {}
            PromptWaitChanged {
                session_id,
                waiting,
                reason,
            } => {
                let waiting = waiting.unwrap_or(false);
                self.waiting = Some(PromptWaitState {
                    waiting,
                    reason: reason.clone(),
                    session_id: session_id.clone().or_else(|| Some(self.session_id.clone())),
                    timestamp: ts_opt(event.timestamp),
                    seq: event.seq,
                });
                changes.push(StateChange::WaitChanged {
                    session_id: self.session_id.clone(),
                    waiting,
                    reason: reason.clone(),
                });
            }

            // ---- turns ---------------------------------------------------
            TurnStarted {
                trigger,
                started_modes,
                model,
                attempt,
            } => {
                let turn_id = resolve_turn_id(event);
                let mut turn = match self.active_turn.take() {
                    Some(existing) if existing.turn_id == turn_id => existing,
                    _ => TurnState::new(&turn_id),
                };
                if turn.started_at.is_none() {
                    turn.started_at = ts_opt(event.timestamp);
                }
                if trigger.is_some() {
                    turn.trigger = trigger.clone();
                }
                if model.is_some() {
                    turn.model = model.clone();
                }
                if attempt.is_some() {
                    turn.attempt = *attempt;
                }
                if started_modes.is_some() {
                    turn.started_modes = started_modes.clone();
                }
                if turn.status.is_none() {
                    turn.status = Some("running".to_string());
                }
                self.active_turn = Some(turn);
                changes.push(StateChange::TurnStarted {
                    session_id: self.session_id.clone(),
                    turn_id,
                    trigger: trigger.clone(),
                    model: model.clone(),
                });
            }
            TurnUpdated { status, data } => {
                let turn_id = event
                    .turn_id
                    .clone()
                    .or_else(|| self.active_turn.as_ref().map(|t| t.turn_id.clone()))
                    .unwrap_or_else(|| format!("turn_{}", event.event_id));
                if self.active_turn.is_none() {
                    let mut turn = TurnState::new(&turn_id);
                    turn.started_at = ts_opt(event.timestamp);
                    self.active_turn = Some(turn);
                }
                let turn = self.active_turn.as_mut().expect("active turn just ensured");
                if status.is_some() {
                    turn.status = status.clone();
                }
                if data.is_some() {
                    turn.data = data.clone();
                }
                let active_id = turn.turn_id.clone();
                changes.push(StateChange::TurnUpdated {
                    session_id: self.session_id.clone(),
                    turn_id: active_id,
                    status: status.clone(),
                });
            }
            TurnEnded {
                outcome,
                stop_reason,
                num_turns,
                duration_ms,
                error,
            } => {
                let fallback_id = resolve_turn_id(event);
                let mut turn = self
                    .active_turn
                    .take()
                    .unwrap_or_else(|| TurnState::new(fallback_id));
                if turn.turn_id.is_empty() {
                    turn.turn_id = resolve_turn_id(event);
                }
                turn.ended_at = ts_opt(event.timestamp);
                turn.outcome = Some(outcome.clone());
                if stop_reason.is_some() {
                    turn.stop_reason = stop_reason.clone();
                }
                if num_turns.is_some() {
                    turn.num_turns = *num_turns;
                }
                if duration_ms.is_some() {
                    turn.duration_ms = *duration_ms;
                }
                if error.is_some() {
                    turn.error = error.clone();
                }
                let ended_id = turn.turn_id.clone();
                self.turns.push(turn);
                changes.push(StateChange::TurnEnded {
                    session_id: self.session_id.clone(),
                    turn_id: ended_id,
                    outcome: outcome.clone(),
                });
            }

            // ---- unknown future payloads --------------------------------
            Unknown => {
                // Forward compatibility: ignore the payload; the cursor has
                // already advanced above.
            }
        }
    }

    // -- stream helpers -----------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    fn apply_stream_snapshot(
        &mut self,
        event: &BerryEvent,
        stream: &StreamRef,
        offset: u64,
        revision: u64,
        text: &str,
        item_id: Option<&String>,
        changes: &mut Vec<StateChange>,
    ) {
        let stream_id = stream.stream_id.clone();
        let existing = self.streams.get(&stream_id);
        if let Some(existing) = existing
            && revision < existing.revision
        {
            // Stale snapshot: keep what we have.
            return;
        }
        let mut buf = StreamBuffer::new(&stream_id, stream.kind, event.turn_id.clone(), event.seq);
        buf.text = text.to_string();
        buf.revision = revision;
        buf.offset = offset;
        buf.item_id = item_id
            .cloned()
            .or_else(|| existing.and_then(|b| b.item_id.clone()));
        if buf.turn_id.is_none() {
            buf.turn_id = existing.and_then(|b| b.turn_id.clone());
        }
        buf.needs_resync = false;
        self.streams.insert(stream_id.clone(), buf);
        changes.push(StateChange::StreamSnapshot {
            session_id: self.session_id.clone(),
            stream_id,
            kind: stream.kind,
            text: text.to_string(),
            revision,
        });
    }

    fn apply_stream_delta(
        &mut self,
        event: &BerryEvent,
        stream: &StreamRef,
        offset: u64,
        delta: &str,
        revision: Option<u64>,
        changes: &mut Vec<StateChange>,
    ) {
        let stream_id = stream.stream_id.clone();
        let kind = stream.kind;
        let existing = self.streams.get(&stream_id);
        if let (Some(rev), Some(existing)) = (revision, existing)
            && rev < existing.revision
        {
            // Stale delta from an older revision: ignore.
            return;
        }
        // `offset` counts the whole stream from its start; a buffer seeded
        // from a snapshot window may hold only the tail of the text, so the
        // accumulated offset is tracked on the buffer rather than derived
        // from the text's length.
        let expected = existing.map(|b| b.offset).unwrap_or(0);
        if offset == expected {
            let buf = self.streams.entry(stream_id.clone()).or_insert_with(|| {
                StreamBuffer::new(&stream_id, kind, event.turn_id.clone(), event.seq)
            });
            buf.kind = kind;
            buf.text.push_str(delta);
            buf.offset += char_len(delta);
            if let Some(rev) = revision
                && rev > buf.revision
            {
                buf.revision = rev;
            }
            if buf.turn_id.is_none() && event.turn_id.is_some() {
                buf.turn_id = event.turn_id.clone();
            }
            buf.seq = event.seq;
            let new_offset = buf.offset;
            let new_revision = buf.revision;
            changes.push(StateChange::StreamDelta {
                session_id: self.session_id.clone(),
                stream_id,
                kind,
                offset: new_offset,
                delta: delta.to_string(),
                revision: new_revision,
            });
        } else {
            {
                let buf = self.streams.entry(stream_id.clone()).or_insert_with(|| {
                    StreamBuffer::new(&stream_id, kind, event.turn_id.clone(), event.seq)
                });
                buf.kind = kind;
                buf.needs_resync = true;
                buf.seq = event.seq;
            }
            let reason =
                format!("stream_offset_mismatch:{stream_id}:expected_{expected}_got_{offset}");
            self.mark_needs_resync(reason.clone());
            changes.push(StateChange::StreamDesync {
                session_id: self.session_id.clone(),
                stream_id,
            });
            changes.push(StateChange::NeedsResync {
                session_id: self.session_id.clone(),
                reason,
            });
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_stream_settled(
        &mut self,
        event: &BerryEvent,
        kind: MessageKind,
        stream: &StreamRef,
        item_id: Option<&String>,
        final_text: &str,
        supersedes: Option<&String>,
        changes: &mut Vec<StateChange>,
    ) {
        let stream_id = stream.stream_id.clone();
        let buffered = self.streams.get(&stream_id);
        let base_msg_id = item_id
            .cloned()
            .or_else(|| buffered.and_then(|b| b.item_id.clone()))
            .or_else(|| {
                supersedes.and_then(|sid| self.streams.get(sid).and_then(|b| b.item_id.clone()))
            })
            .unwrap_or_else(|| stream_id.clone());
        let turn_id = event
            .turn_id
            .clone()
            .or_else(|| buffered.and_then(|b| b.turn_id.clone()))
            .or_else(|| {
                supersedes.and_then(|sid| self.streams.get(sid).and_then(|b| b.turn_id.clone()))
            });
        // A live settle never overwrites a replayed one that happens to reuse
        // the same item id (a forked session restarts agent-side turn ids at
        // `turn_1`, so its new `msg-turn_1` collides with copied history).
        // Settles of the same origin still replace, preserving re-settle
        // semantics; a live settle replaces the live message derived earlier
        // for the same base id.
        let incoming_replay = event.origin == Some(Origin::Replay);
        let derived_prefix = format!("{base_msg_id}#");
        let replace_id: Option<String> = if incoming_replay {
            self.messages
                .iter()
                .find(|m| m.id == base_msg_id && m.kind == kind && m.origin == Some(Origin::Replay))
                .map(|m| m.id.clone())
        } else {
            self.messages
                .iter()
                .find(|m| {
                    m.kind == kind
                        && m.origin != Some(Origin::Replay)
                        && (m.id == base_msg_id || m.id.starts_with(&derived_prefix))
                })
                .map(|m| m.id.clone())
        };
        let msg_id = match replace_id {
            Some(id) => id,
            None => {
                let mut candidate = base_msg_id.clone();
                if self.messages.iter().any(|m| m.id == candidate) {
                    let seq_part = event.seq.unwrap_or(0);
                    candidate = format!("{base_msg_id}#{seq_part}");
                    let mut n = 2;
                    while self.messages.iter().any(|m| m.id == candidate) {
                        candidate = format!("{base_msg_id}#{seq_part}#{n}");
                        n += 1;
                    }
                }
                candidate
            }
        };

        let remove_ids: Vec<String> = self
            .streams
            .iter()
            .filter(|(sid, buf)| {
                *sid == &stream_id
                    || supersedes.is_some_and(|s| s == *sid)
                    || buf.item_id.as_deref() == Some(msg_id.as_str())
            })
            .map(|(sid, _)| sid.clone())
            .collect();
        let mut removed = Vec::new();
        for sid in remove_ids {
            if self.streams.remove(&sid).is_some() {
                removed.push(sid);
            }
        }

        self.upsert_message(TimelineMessage {
            id: msg_id.clone(),
            role: MessageRole::Assistant,
            kind,
            text: final_text.to_string(),
            turn_id,
            seq: event.seq,
            timestamp: ts_opt(event.timestamp),
            stream_id: Some(stream_id.clone()),
            local_id: None,
            origin: event.origin,
        });

        for sid in removed {
            changes.push(StateChange::StreamRemoved {
                session_id: self.session_id.clone(),
                stream_id: sid,
            });
        }
        changes.push(StateChange::MessageSettled {
            session_id: self.session_id.clone(),
            item_id: msg_id,
            kind,
            text: final_text.to_string(),
            stream_id,
            supersedes_stream_id: supersedes.cloned(),
        });
    }

    /// Insert or replace a timeline message. Sequenced messages are kept in
    /// ascending `seq` order; unsequenced (locally-known user) messages are
    /// appended at the end at the time they are created.
    fn upsert_message(&mut self, msg: TimelineMessage) {
        if let Some(existing) = self.messages.iter_mut().find(|m| m.id == msg.id) {
            *existing = msg;
            return;
        }
        let insert_at = match msg.seq {
            Some(seq) => self
                .messages
                .iter()
                .position(|m| m.seq.is_some_and(|s| s > seq))
                .unwrap_or(self.messages.len()),
            None => self.messages.len(),
        };
        self.messages.insert(insert_at, msg);
    }

    /// Ensure a user message exists for `local_id` (clientMessageId). Returns
    /// `Some((item_id, changed))` when created or its text changed.
    pub fn ensure_user_message(
        &mut self,
        local_id: &str,
        text: &str,
        timestamp: Option<i64>,
    ) -> Option<(String, bool)> {
        if let Some(existing) = self
            .messages
            .iter_mut()
            .find(|m| m.local_id.as_deref() == Some(local_id) || m.id == local_id)
        {
            if existing.text == text {
                return None;
            }
            existing.text = text.to_string();
            if timestamp.is_some() {
                existing.timestamp = timestamp;
            }
            return Some((existing.id.clone(), true));
        }
        let msg = TimelineMessage {
            id: local_id.to_string(),
            role: MessageRole::User,
            kind: MessageKind::Message,
            text: text.to_string(),
            turn_id: None,
            seq: None,
            timestamp,
            stream_id: None,
            local_id: Some(local_id.to_string()),
            origin: None,
        };
        self.messages.push(msg);
        Some((local_id.to_string(), true))
    }

    // -- tool helper --------------------------------------------------------

    fn apply_tool_record(
        &mut self,
        _event: &BerryEvent,
        record: &ToolCallRecord,
        implied: Option<ToolStatus>,
        changes: &mut Vec<StateChange>,
    ) {
        let call_id = record.call_id.clone();
        let existed = self.tools.contains_key(&call_id);
        let existing = self.tools.get(&call_id).cloned().unwrap_or_default();
        let mut merged = existing.clone();
        merged.call_id = call_id.clone();
        if record.native_call_id.is_some() {
            merged.native_call_id = record.native_call_id.clone();
        }
        if record.name.is_some() {
            merged.name = record.name.clone();
        }
        if record.native_name.is_some() {
            merged.native_name = record.native_name.clone();
        }
        if record.title.is_some() {
            merged.title = record.title.clone();
        }
        if record.kind != ToolKind::Other || existing.kind == ToolKind::Other {
            merged.kind = record.kind;
        }
        let status = if record.status != ToolStatus::Pending {
            record.status
        } else {
            match implied {
                Some(s) if is_terminal_tool_status(s) => s,
                Some(s) if !existed || existing.status == ToolStatus::Pending => s,
                Some(_) => existing.status,
                None if !existed || existing.status == ToolStatus::Pending => {
                    ToolStatus::InProgress
                }
                None => existing.status,
            }
        };
        merged.status = status;
        if record.scope.is_some() {
            merged.scope = record.scope.clone();
        }
        if record.input.is_some() {
            merged.input = record.input.clone();
        }
        if record.output.is_some() {
            merged.output = record.output.clone();
        }
        if record.changes.is_some() {
            merged.changes = record.changes.clone();
        }
        if record.progress.is_some() {
            merged.progress = record.progress.clone();
        }
        if record.exit_code.is_some() {
            merged.exit_code = record.exit_code;
        }
        if record.error.is_some() {
            merged.error = record.error.clone();
        }
        self.tools.insert(call_id.clone(), merged);
        if !existed {
            self.tools_order.push(call_id.clone());
        }
        changes.push(StateChange::ToolUpdated {
            session_id: self.session_id.clone(),
            call_id,
            status,
        });
    }

    // -- permission / question helpers -------------------------------------

    fn upsert_resolved_permission(&mut self, outcome: ResolvedPermission) {
        if let Some(existing) = self
            .resolved_permissions
            .iter_mut()
            .find(|p| p.request_id == outcome.request_id)
        {
            *existing = outcome;
        } else {
            self.resolved_permissions.push(outcome);
        }
    }

    fn upsert_resolved_question(&mut self, outcome: ResolvedQuestion) {
        if let Some(existing) = self
            .resolved_questions
            .iter_mut()
            .find(|q| q.request_id == outcome.request_id)
        {
            *existing = outcome;
        } else {
            self.resolved_questions.push(outcome);
        }
    }

    // -- workflow / background / subagent helpers --------------------------

    fn apply_workflow(
        &mut self,
        event: &BerryEvent,
        incoming: &WorkflowRecord,
        implied_status: &str,
        changes: &mut Vec<StateChange>,
    ) {
        let workflow_id = incoming.workflow_id.clone();
        let existing = self
            .workflows
            .get(&workflow_id)
            .cloned()
            .unwrap_or_default();
        let existed = self.workflows.contains_key(&workflow_id);
        let mut merged = existing.clone();
        merged.workflow_id = workflow_id.clone();
        if incoming.session_id.is_some() {
            merged.session_id = incoming.session_id.clone();
        }
        if incoming.turn_id.is_some() {
            merged.turn_id = incoming.turn_id.clone();
        }
        if incoming.name.is_some() {
            merged.name = incoming.name.clone();
        }
        if incoming.description.is_some() {
            merged.description = incoming.description.clone();
        }
        merged.status = if !incoming.status.is_empty() {
            incoming.status.clone()
        } else if !implied_status.is_empty() {
            implied_status.to_string()
        } else if existed {
            existing.status.clone()
        } else {
            "unknown".to_string()
        };
        if incoming.background.is_some() {
            merged.background = incoming.background;
        }
        if incoming.job_id.is_some() {
            merged.job_id = incoming.job_id.clone();
        }
        if !incoming.phases.is_empty() {
            merged.phases = incoming.phases.clone();
        }
        if !incoming.agents.is_empty() {
            merged.agents = incoming.agents.clone();
        }
        if incoming.return_value.is_some() {
            merged.return_value = incoming.return_value.clone();
        }
        if incoming.error.is_some() {
            merged.error = incoming.error.clone();
        }
        if incoming.script_path.is_some() {
            merged.script_path = incoming.script_path.clone();
        }
        if incoming.started_at.is_some() {
            merged.started_at = incoming.started_at;
        }
        if incoming.updated_at.is_some() {
            merged.updated_at = incoming.updated_at;
        } else if event.timestamp != 0 {
            merged.updated_at = Some(event.timestamp);
        }
        self.workflows.insert(workflow_id.clone(), merged.clone());
        changes.push(StateChange::WorkflowChanged {
            session_id: self.session_id.clone(),
            workflow_id,
            status: merged.status,
        });
    }

    fn apply_background(
        &mut self,
        event: &BerryEvent,
        incoming: &BackgroundTaskRecord,
        implied_status: Option<&str>,
        mark_attention: bool,
        changes: &mut Vec<StateChange>,
    ) {
        let task_id = incoming.task_id.clone();
        let existed = self.background.contains_key(&task_id);
        let existing = self.background.get(&task_id).cloned().unwrap_or_default();
        let mut merged = existing.clone();
        merged.task_id = task_id.clone();
        if incoming.session_id.is_some() {
            merged.session_id = incoming.session_id.clone();
        }
        if incoming.turn_id.is_some() {
            merged.turn_id = incoming.turn_id.clone();
        }
        if !incoming.kind.is_empty() {
            merged.kind = incoming.kind.clone();
        }
        if incoming.label.is_some() {
            merged.label = incoming.label.clone();
        }
        if incoming.description.is_some() {
            merged.description = incoming.description.clone();
        }
        if incoming.command.is_some() {
            merged.command = incoming.command.clone();
        }
        merged.status = if !incoming.status.is_empty() {
            incoming.status.clone()
        } else if let Some(status) = implied_status {
            status.to_string()
        } else if existed {
            existing.status.clone()
        } else {
            "unknown".to_string()
        };
        merged.awaited = incoming.awaited.or(existing.awaited);
        merged.needs_user_action = incoming.needs_user_action.or(existing.needs_user_action);
        if mark_attention && merged.needs_user_action.is_none() {
            merged.needs_user_action = Some(true);
        }
        if incoming.parent_task_id.is_some() {
            merged.parent_task_id = incoming.parent_task_id.clone();
        }
        if incoming.native_item_id.is_some() {
            merged.native_item_id = incoming.native_item_id.clone();
        }
        if incoming.tool_call_id.is_some() {
            merged.tool_call_id = incoming.tool_call_id.clone();
        }
        if incoming.exit_code.is_some() {
            merged.exit_code = incoming.exit_code;
        }
        if incoming.output_path.is_some() {
            merged.output_path = incoming.output_path.clone();
        }
        if incoming.stoppable.is_some() {
            merged.stoppable = incoming.stoppable;
        }
        if incoming.started_at.is_some() {
            merged.started_at = incoming.started_at;
        }
        if incoming.settled_at.is_some() {
            merged.settled_at = incoming.settled_at;
        } else if event.payload.type_name() == "background.finished" && merged.settled_at.is_none()
        {
            merged.settled_at = ts_opt(event.timestamp);
        }
        if incoming.provenance.is_some() {
            merged.provenance = incoming.provenance.clone();
        }
        if incoming.confidence.is_some() {
            merged.confidence = incoming.confidence.clone();
        }
        self.background.insert(task_id.clone(), merged.clone());
        changes.push(StateChange::BackgroundChanged {
            session_id: self.session_id.clone(),
            task_id,
            status: merged.status,
        });
    }

    fn apply_subagent(
        &mut self,
        _event: &BerryEvent,
        incoming: &SubagentRecord,
        implied_status: &str,
        changes: &mut Vec<StateChange>,
    ) {
        let agent_id = incoming.agent_id.clone();
        let existed = self.subagents.contains_key(&agent_id);
        let existing = self.subagents.get(&agent_id).cloned().unwrap_or_default();
        let mut merged = existing.clone();
        merged.agent_id = agent_id.clone();
        if incoming.parent_agent_id.is_some() {
            merged.parent_agent_id = incoming.parent_agent_id.clone();
        }
        if incoming.session_id.is_some() {
            merged.session_id = incoming.session_id.clone();
        }
        if incoming.turn_id.is_some() {
            merged.turn_id = incoming.turn_id.clone();
        }
        if incoming.origin.is_some() {
            merged.origin = incoming.origin.clone();
        }
        if incoming.driver.is_some() {
            merged.driver = incoming.driver.clone();
        }
        if incoming.title.is_some() {
            merged.title = incoming.title.clone();
        }
        if incoming.prompt.is_some() {
            merged.prompt = incoming.prompt.clone();
        }
        if incoming.agent_type.is_some() {
            merged.agent_type = incoming.agent_type.clone();
        }
        if incoming.model.is_some() {
            merged.model = incoming.model.clone();
        }
        merged.status = if !incoming.status.is_empty() {
            incoming.status.clone()
        } else if !implied_status.is_empty() {
            implied_status.to_string()
        } else if existed {
            existing.status.clone()
        } else {
            "unknown".to_string()
        };
        if incoming.workflow_id.is_some() {
            merged.workflow_id = incoming.workflow_id.clone();
        }
        if incoming.result.is_some() {
            merged.result = incoming.result.clone();
        }
        if incoming.error.is_some() {
            merged.error = incoming.error.clone();
        }
        if incoming.tokens.is_some() {
            merged.tokens = incoming.tokens;
        }
        self.subagents.insert(agent_id.clone(), merged.clone());
        changes.push(StateChange::SubagentChanged {
            session_id: self.session_id.clone(),
            agent_id,
            status: merged.status,
        });
    }

    // -- error helpers ------------------------------------------------------

    fn upsert_error_entry(&mut self, error: &ErrorRecord, event: &BerryEvent) {
        if !error.id.is_empty()
            && let Some(entry) = self.errors.iter_mut().find(|e| e.error.id == error.id)
        {
            entry.error = error.clone();
            entry.resolved = false;
            entry.timestamp = ts_opt(event.timestamp);
            entry.seq = event.seq;
            return;
        }
        self.errors.push(ErrorEntry {
            error: error.clone(),
            resolved: false,
            retry: None,
            timestamp: ts_opt(event.timestamp),
            seq: event.seq,
        });
    }

    fn apply_error_retry(
        &mut self,
        event: &BerryEvent,
        error: Option<&ErrorRecord>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
        retry_after_ms: Option<i64>,
        changes: &mut Vec<StateChange>,
    ) {
        let mut error_id = error.map(|e| e.id.clone()).filter(|id| !id.is_empty());
        if let Some(err) = error {
            self.upsert_error_entry(err, event);
            if error_id.is_none() {
                // Error record had no id: attach to the entry we just made.
                error_id = self
                    .errors
                    .iter()
                    .rev()
                    .find(|e| !e.resolved)
                    .map(|e| e.error.id.clone())
                    .filter(|id| !id.is_empty());
            }
        }
        let info = ErrorRetryInfo {
            error_id: error_id.clone(),
            attempt,
            max_attempts,
            retry_after_ms,
            message: error.map(|e| e.message.clone()),
            timestamp: ts_opt(event.timestamp),
        };
        let target_index = match &error_id {
            Some(id) if !id.is_empty() => self.errors.iter().position(|e| e.error.id == *id),
            _ => self.errors.iter().rposition(|e| !e.resolved),
        };
        match target_index {
            Some(idx) => {
                let entry = &mut self.errors[idx];
                if error.is_some() {
                    if entry.error.attempt.is_none() {
                        entry.error.attempt = attempt;
                    }
                    if entry.error.max_attempts.is_none() {
                        entry.error.max_attempts = max_attempts;
                    }
                }
                entry.retry = Some(info);
                if error_id.is_none() && !entry.error.id.is_empty() {
                    error_id = Some(entry.error.id.clone());
                }
            }
            None => {
                self.last_error_retry = Some(info);
            }
        }
        changes.push(StateChange::ErrorRetry {
            session_id: self.session_id.clone(),
            error_id,
            attempt,
            max_attempts,
            retry_after_ms,
        });
    }

    // -- compaction helper --------------------------------------------------

    /// Find the compaction item for this event, creating a new one when
    /// needed. Items are matched by `compactionId`; when absent, the latest
    /// in-progress (`started` / `summary`) item is reused.
    fn compaction_slot(&mut self, compaction_id: Option<&str>, event: &BerryEvent) -> usize {
        let existing = match compaction_id {
            Some(cid) => self
                .compactions
                .iter()
                .position(|c| c.compaction_id.as_deref() == Some(cid)),
            None => self
                .compactions
                .iter()
                .rposition(|c| matches!(c.status.as_str(), "started" | "summary")),
        };
        match existing {
            Some(idx) => idx,
            None => {
                let id = compaction_id
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("compaction_{}", event.event_id));
                self.compactions.push(CompactionItem {
                    id,
                    compaction_id: compaction_id.map(str::to_string),
                    status: "started".to_string(),
                    trigger: None,
                    summary: None,
                    tokens_before: None,
                    tokens_after: None,
                    error: None,
                    started_at: None,
                    completed_at: None,
                    duration_ms: None,
                    timestamp: None,
                    seq: None,
                });
                self.compactions.len() - 1
            }
        }
    }

    // -- prompt helpers -----------------------------------------------------

    fn prompt_key_for(
        &self,
        client_message_id: Option<&str>,
        local_id: Option<&str>,
    ) -> Option<String> {
        for (key, prompt) in &self.prompts {
            if client_message_id.is_some()
                && client_message_id.is_some_and(|id| {
                    prompt.client_message_id.as_deref() == Some(id)
                        || prompt.local_id.as_deref() == Some(id)
                })
            {
                return Some(key.clone());
            }
            if local_id.is_some()
                && local_id.is_some_and(|id| {
                    prompt.local_id.as_deref() == Some(id)
                        || prompt.client_message_id.as_deref() == Some(id)
                })
            {
                return Some(key.clone());
            }
        }
        client_message_id.or(local_id).map(str::to_string)
    }

    #[allow(clippy::too_many_arguments)]
    fn upsert_prompt(
        &mut self,
        event: &BerryEvent,
        client_message_id: Option<&str>,
        local_id: Option<&str>,
        status: PromptStatus,
        text: Option<&str>,
        reason: Option<&str>,
        verdict: Option<&str>,
        changes: &mut Vec<StateChange>,
    ) {
        let Some(key) = self.prompt_key_for(client_message_id, local_id) else {
            return;
        };
        let entry = self
            .prompts
            .entry(key.clone())
            .or_insert_with(|| PromptState {
                key: key.clone(),
                client_message_id: client_message_id.map(str::to_string),
                local_id: local_id.map(str::to_string),
                text: text.map(str::to_string),
                status,
                reason: reason.map(str::to_string),
                verdict: verdict.map(str::to_string),
                timestamp: ts_opt(event.timestamp),
                seq: event.seq,
            });
        if entry.client_message_id.is_none() {
            entry.client_message_id = client_message_id.map(str::to_string);
        }
        if entry.local_id.is_none() {
            entry.local_id = local_id.map(str::to_string);
        }
        if let Some(text) = text {
            entry.text = Some(text.to_string());
        }
        if let Some(reason) = reason {
            entry.reason = Some(reason.to_string());
        }
        if let Some(verdict) = verdict {
            entry.verdict = Some(verdict.to_string());
        }
        entry.status = status;
        entry.timestamp = ts_opt(event.timestamp);
        entry.seq = event.seq;
        changes.push(StateChange::PromptUpdated {
            session_id: self.session_id.clone(),
            key,
            status,
        });
    }
}

fn upsert_command_run(commands: &mut Vec<CommandRunRecord>, record: CommandRunRecord) {
    if let Some(existing) = commands
        .iter_mut()
        .find(|item| item.command_id == record.command_id)
    {
        *existing = record;
    } else {
        commands.push(record);
    }
    if commands.len() > 100 {
        let excess = commands.len() - 100;
        commands.drain(0..excess);
    }
}

// ---------------------------------------------------------------------------
// StateChange
// ---------------------------------------------------------------------------

/// Incremental notification describing one mutation produced by
/// [`apply_event`] (and the resync helpers). Every variant carries
/// `session_id` so multi-session consumers can route changes.
///
/// The enum is `Serialize + Deserialize` (internally tagged with `type`) so
/// FFI layers can forward it as JSON or map it to generated unions.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum StateChange {
    SessionReset {
        session_id: String,
        epoch: i64,
    },
    SessionTitleChanged {
        session_id: String,
        title: String,
    },
    SessionStateChanged {
        session_id: String,
        state: String,
    },
    SessionModeChanged {
        session_id: String,
        mode: Option<String>,
        permission_mode: Option<String>,
        interaction_mode: Option<String>,
    },
    SessionConfigChanged {
        session_id: String,
        config: SessionConfigRecord,
    },
    SessionCommandsChanged {
        session_id: String,
    },
    CommandUpdated {
        session_id: String,
        command_id: String,
    },
    StreamSnapshot {
        session_id: String,
        stream_id: String,
        kind: StreamKind,
        text: String,
        revision: u64,
    },
    StreamDelta {
        session_id: String,
        stream_id: String,
        kind: StreamKind,
        offset: u64,
        delta: String,
        revision: u64,
    },
    StreamRemoved {
        session_id: String,
        stream_id: String,
    },
    StreamDesync {
        session_id: String,
        stream_id: String,
    },
    MessageSettled {
        session_id: String,
        item_id: String,
        kind: MessageKind,
        text: String,
        stream_id: String,
        supersedes_stream_id: Option<String>,
    },
    UserMessage {
        session_id: String,
        item_id: String,
        text: String,
    },
    ToolUpdated {
        session_id: String,
        call_id: String,
        status: ToolStatus,
    },
    TurnStarted {
        session_id: String,
        turn_id: String,
        trigger: Option<String>,
        model: Option<String>,
    },
    TurnUpdated {
        session_id: String,
        turn_id: String,
        status: Option<String>,
    },
    TurnEnded {
        session_id: String,
        turn_id: String,
        outcome: String,
    },
    PermissionRequested {
        session_id: String,
        request_id: String,
    },
    PermissionResolved {
        session_id: String,
        request_id: String,
        outcome: String,
    },
    PermissionCancelled {
        session_id: String,
        request_id: String,
        reason: Option<String>,
    },
    QuestionRequested {
        session_id: String,
        request_id: String,
    },
    QuestionResolved {
        session_id: String,
        request_id: String,
    },
    QuestionCancelled {
        session_id: String,
        request_id: String,
        reason: Option<String>,
    },
    PlanChanged {
        session_id: String,
        plan_id: String,
    },
    PlanRemoved {
        session_id: String,
        plan_id: String,
    },
    GoalChanged {
        session_id: String,
        goal_id: String,
        status: GoalStatus,
    },
    GoalCleared {
        session_id: String,
        goal_id: Option<String>,
        reason: Option<String>,
    },
    GoalCommand {
        session_id: String,
        action: String,
    },
    WorkflowChanged {
        session_id: String,
        workflow_id: String,
        status: String,
    },
    WorkflowRemoved {
        session_id: String,
        workflow_id: String,
    },
    BackgroundChanged {
        session_id: String,
        task_id: String,
        status: String,
    },
    BackgroundSnapshot {
        session_id: String,
        count: usize,
    },
    BackgroundLost {
        session_id: String,
        task_id: String,
        reason: Option<String>,
    },
    SubagentChanged {
        session_id: String,
        agent_id: String,
        status: String,
    },
    UsageChanged {
        session_id: String,
    },
    UsageRoundSummary {
        session_id: String,
        summary: Value,
    },
    RateLimitChanged {
        session_id: String,
        info: Value,
    },
    ErrorOccurred {
        session_id: String,
        error_id: String,
        kind: String,
        message: String,
    },
    ErrorRetry {
        session_id: String,
        error_id: Option<String>,
        attempt: Option<u32>,
        max_attempts: Option<u32>,
        retry_after_ms: Option<i64>,
    },
    ErrorResolved {
        session_id: String,
        error_id: Option<String>,
    },
    Notice {
        session_id: String,
        notice: NoticeItem,
    },
    CompactionChanged {
        session_id: String,
        compaction_id: Option<String>,
        status: String,
    },
    ArtifactImage {
        session_id: String,
        image_id: String,
    },
    ArtifactDiff {
        session_id: String,
        call_id: Option<String>,
        path: Option<String>,
    },
    PromptUpdated {
        session_id: String,
        key: String,
        status: PromptStatus,
    },
    WaitChanged {
        session_id: String,
        waiting: bool,
        reason: Option<String>,
    },
    NeedsResync {
        session_id: String,
        reason: String,
    },
    SnapshotApplied {
        session_id: String,
        epoch: i64,
        cursor: Option<EventCursor>,
    },
}

// ---------------------------------------------------------------------------
// Free functions (the public pure API)
// ---------------------------------------------------------------------------

/// Apply one event to the client state. Pure and infallible.
pub fn apply_event(state: &mut ClientState, event: &BerryEvent) -> Vec<StateChange> {
    let session_id = event.session_id.clone();
    let session = state
        .sessions
        .entry(session_id.clone())
        .or_insert_with(|| SessionState::new(&session_id));
    session.apply(event)
}

/// Mark a session as needing a resync snapshot (e.g. after
/// `hub.snapshot-required` or `hub.event-gap`). Does not clear existing state;
/// call [`apply_snapshot`] or [`reset_session_for_resync`] when the snapshot
/// arrives / before refetching.
pub fn handle_snapshot_required(
    state: &mut ClientState,
    session_id: &str,
    reason: &str,
) -> Vec<StateChange> {
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    session.needs_resync = true;
    session.resync_reason = Some(reason.to_string());
    vec![StateChange::NeedsResync {
        session_id: session_id.to_string(),
        reason: reason.to_string(),
    }]
}

/// Clear a session's derived state and mark it for resync (cursor reset to
/// `None`, `needs_resync = true`). Use before pulling a fresh snapshot.
pub fn reset_session_for_resync(
    state: &mut ClientState,
    session_id: &str,
    reason: &str,
) -> Vec<StateChange> {
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    session.reset_for_resync(reason);
    vec![StateChange::NeedsResync {
        session_id: session_id.to_string(),
        reason: reason.to_string(),
    }]
}

/// Snapshot payload accepted by [`apply_snapshot`]. The hub's snapshot
/// endpoint is planned for M2; this is the client-side shape it should
/// populate. Mirrors the derived [`crate::view::SessionView`] data.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub session_id: String,
    #[serde(default)]
    pub epoch: i64,
    #[serde(default)]
    pub cursor: Option<EventCursor>,
    #[serde(default)]
    pub last_seq: i64,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub mode: Option<SessionModeInfo>,
    #[serde(default)]
    pub messages: Vec<TimelineMessage>,
    #[serde(default)]
    pub tools: Vec<ToolCallRecord>,
    #[serde(default)]
    pub pending_permissions: Vec<PermissionRequestRecord>,
    #[serde(default)]
    pub questions: Vec<QuestionRecord>,
    #[serde(default)]
    pub plan: Option<PlanRecord>,
    #[serde(default)]
    pub goal: Option<GoalRecord>,
    #[serde(default)]
    pub workflows: Vec<WorkflowRecord>,
    #[serde(default)]
    pub background: Vec<BackgroundTaskRecord>,
    #[serde(default)]
    pub subagents: Vec<SubagentRecord>,
    #[serde(default)]
    pub usage: Option<UsageRecord>,
    #[serde(default)]
    pub active_turn: Option<TurnState>,
    #[serde(default)]
    pub turns: Vec<TurnState>,
    #[serde(default)]
    pub errors: Vec<ErrorEntry>,
    #[serde(default)]
    pub notices: Vec<NoticeItem>,
    #[serde(default)]
    pub compactions: Vec<CompactionItem>,
}

/// Replace a session's state with an authoritative snapshot. Clears
/// `needs_resync` / `resync_reason`; replay should resume after
/// `snapshot.cursor`.
pub fn apply_snapshot(state: &mut ClientState, snapshot: &SessionSnapshot) -> Vec<StateChange> {
    let mut session = SessionState::new(&snapshot.session_id);
    session.epoch = snapshot.epoch;
    session.cursor = snapshot.cursor;
    session.last_seq = snapshot.last_seq;
    session.title = snapshot.title.clone();
    session.state = snapshot.state.clone();
    session.mode = snapshot.mode.clone();
    session.messages = snapshot.messages.clone();
    for tool in &snapshot.tools {
        if !session.tools.contains_key(&tool.call_id) {
            session.tools_order.push(tool.call_id.clone());
        }
        session.tools.insert(tool.call_id.clone(), tool.clone());
    }
    for request in &snapshot.pending_permissions {
        session
            .permissions
            .insert(request.request_id.clone(), request.clone());
    }
    for question in &snapshot.questions {
        session
            .questions
            .insert(question.request_id.clone(), question.clone());
    }
    session.plan = snapshot.plan.clone();
    session.goal = snapshot.goal.clone();
    for workflow in &snapshot.workflows {
        session
            .workflows
            .insert(workflow.workflow_id.clone(), workflow.clone());
    }
    for task in &snapshot.background {
        session
            .background
            .insert(task.task_id.clone(), task.clone());
    }
    for subagent in &snapshot.subagents {
        session
            .subagents
            .insert(subagent.agent_id.clone(), subagent.clone());
    }
    session.usage = snapshot.usage.clone();
    session.active_turn = snapshot.active_turn.clone();
    session.turns = snapshot.turns.clone();
    session.errors = snapshot.errors.clone();
    session.notices = snapshot.notices.clone();
    session.compactions = snapshot.compactions.clone();
    session.needs_resync = false;
    session.resync_reason = None;

    let session_id = snapshot.session_id.clone();
    let epoch = snapshot.epoch;
    let cursor = snapshot.cursor;
    state.sessions.insert(session_id.clone(), session);
    vec![StateChange::SnapshotApplied {
        session_id,
        epoch,
        cursor,
    }]
}

/// Append (or update) a locally-known user message and return the resulting
/// notifications. Used by the optimistic send path (`send_prompt`) before the
/// hub echoes `prompt.queued`.
pub fn append_local_user_message(
    state: &mut ClientState,
    session_id: &str,
    local_id: &str,
    text: &str,
) -> Vec<StateChange> {
    let now = now_ms();
    let timestamp = if now == 0 { None } else { Some(now) };
    append_local_user_message_at(state, session_id, local_id, text, timestamp)
}

/// Like [`append_local_user_message`] but with an explicit timestamp (`None`
/// leaves the new message's timestamp unset). Useful on `wasm32-unknown-unknown`
/// where [`now_ms`] has no system clock and the host supplies the time.
pub fn append_local_user_message_at(
    state: &mut ClientState,
    session_id: &str,
    local_id: &str,
    text: &str,
    timestamp: Option<i64>,
) -> Vec<StateChange> {
    let session = state
        .sessions
        .entry(session_id.to_string())
        .or_insert_with(|| SessionState::new(session_id));
    let mut changes = Vec::new();
    if let Some((item_id, _changed)) = session.ensure_user_message(local_id, text, timestamp) {
        changes.push(StateChange::UserMessage {
            session_id: session_id.to_string(),
            item_id,
            text: text.to_string(),
        });
    }
    changes
}
