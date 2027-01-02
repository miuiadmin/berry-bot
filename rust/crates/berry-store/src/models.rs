//! Row and DTO-adjacent models owned by the store. Protocol DTO conversion
//! keeps the wire contract in `berry-protocol`.

use berry_protocol::{
    AttachmentRef, BerryEvent, DeviceDto, EventBatchKind, EventBatchResponse, EventCursor, FileDto,
    ScratchlistDto, SessionDto, UserDto,
};
use serde_json::Value;

use crate::projection::SessionStateProjection;

#[derive(Debug, Clone)]
pub struct SessionRow {
    pub id: String,
    pub namespace: String,
    pub machine_id: Option<String>,
    pub tag: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub status: String,
    pub title: Option<String>,
    pub title_locked: bool,
    pub pinned: bool,
    pub pinned_at: Option<i64>,
    pub permission_mode: Option<String>,
    pub interaction_mode: Option<String>,
    /// The old Web's global pin (column; metadata `globalPinned` is mirrored).
    pub global_pinned: bool,
    /// Reasoning effort (column; metadata `modelReasoningEffort`/`effort` mirrored).
    pub reasoning_effort: Option<String>,
    /// The agent's own session id, and the agent that owns it.
    pub native_session_id: Option<String>,
    pub native_session_agent: Option<String>,
    pub metadata: Option<Value>,
    pub epoch: i64,
    pub last_seq: i64,
    /// Seq of the latest event that changed the visible transcript (see 0017).
    pub transcript_seq: i64,
    pub last_event_at: Option<i64>,
    /// When the user last sent a message (the old hub's `lastUserMessageAt`).
    /// Absent before any user input; monotonic across deletion and rewind.
    pub last_user_message_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One session row's live-turn columns (migration 0022), read by the hub at
/// startup to restore its active-turn cache.
#[derive(Debug, Clone)]
pub struct SessionActiveTurnRow {
    pub session_id: String,
    pub active_turn_id: String,
    pub active_turn_started_at: Option<i64>,
    pub dispatched_command_id: Option<String>,
    pub active_prompt_message_id: Option<String>,
    pub updated_at: i64,
    pub machine_id: Option<String>,
}

impl SessionRow {
    pub fn to_dto(&self) -> SessionDto {
        SessionDto {
            id: self.id.clone(),
            namespace: self.namespace.clone(),
            machine_id: self.machine_id.clone(),
            tag: self.tag.clone(),
            agent: self.agent.clone(),
            model: self.model.clone(),
            cwd: self.cwd.clone(),
            status: Some(self.status.clone()),
            title: self.title.clone(),
            title_locked: self.title_locked,
            pinned: self.pinned,
            pinned_at: self.pinned_at,
            unread_count: None,
            last_read_seq: None,
            manual_unread: None,
            read_state_version: None,
            permission_mode: self.permission_mode.clone(),
            interaction_mode: self.interaction_mode.clone(),
            active_task_count: None,
            next_task_run_at: None,
            thinking: None,
            active_turn_id: None,
            active_turn_status: None,
            active_turn_started_at: None,
            status_summary: None,
            epoch: self.epoch,
            last_seq: self.last_seq,
            transcript_seq: self.transcript_seq,
            created_at: self.created_at,
            updated_at: self.updated_at,
            last_event_at: self.last_event_at,
            last_user_message_at: self.last_user_message_at,
            metadata: self.metadata.clone(),
            // Decided by the hub from the runners connected right now.
            availability: None,
        }
    }
}

/// Input for get-or-create session.
#[derive(Debug, Clone, Default)]
pub struct NewSession {
    pub id: Option<String>,
    pub namespace: Option<String>,
    pub machine_id: Option<String>,
    pub tag: Option<String>,
    pub agent: Option<String>,
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub metadata: Option<Value>,
}

#[derive(Debug, Clone)]
pub struct MachineRow {
    pub id: String,
    pub namespace: String,
    pub name: Option<String>,
    pub runner_version: Option<String>,
    pub capabilities: Option<Value>,
    pub online_state: String,
    pub last_seen_at: Option<i64>,
    pub metadata: Option<Value>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct NewMachine {
    pub id: String,
    pub namespace: Option<String>,
    pub name: Option<String>,
    pub runner_version: Option<String>,
    pub capabilities: Option<Value>,
    pub online: bool,
}

/// A machine registered without a live runner, as the legacy importer does for
/// the machines of an old installation: it exists so sessions can name their
/// machine, but nothing is connected for it yet.
#[derive(Debug, Clone, Default)]
pub struct MachineRegistration {
    pub id: String,
    pub namespace: Option<String>,
    pub name: Option<String>,
    pub runner_version: Option<String>,
    /// When the machine was first registered in the old installation.
    pub created_at: Option<i64>,
}

/// Result of appending one event. `event.epoch/seq/ingested_at` are filled in;
/// `deduplicated` is true when the same `(session, eventId)` already existed.
#[derive(Debug, Clone)]
pub struct AppendOutcome {
    pub event: BerryEvent,
    pub deduplicated: bool,
}

/// One page of the event log.
#[derive(Debug, Clone)]
pub struct EventPage {
    pub kind: EventBatchKind,
    pub events: Vec<BerryEvent>,
    pub next_cursor: Option<EventCursor>,
    pub has_more: bool,
    pub reason: Option<String>,
}

impl EventPage {
    pub fn snapshot_required(after: Option<EventCursor>, reason: impl Into<String>) -> Self {
        Self {
            kind: EventBatchKind::SnapshotRequired,
            events: Vec::new(),
            next_cursor: after,
            has_more: false,
            reason: Some(reason.into()),
        }
    }

    pub fn to_batch_response(&self) -> EventBatchResponse {
        EventBatchResponse {
            kind: self.kind,
            events: self.events.clone(),
            next_cursor: self.next_cursor,
            has_more: self.has_more,
            reason: self.reason.clone(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct NewMessage {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub local_id: Option<String>,
    pub role: Option<String>,
    pub content: Value,
    pub created_at: i64,
}

/// One full-text message hit returned by [`crate::Store::search_messages`].
#[derive(Debug, Clone, PartialEq)]
pub struct MessageSearchHit {
    pub session_id: String,
    pub message_id: String,
    pub seq: i64,
    pub role: Option<String>,
    pub snippet: String,
    pub created_at: i64,
    pub session_tag: Option<String>,
    pub session_title: Option<String>,
}

impl MessageSearchHit {
    pub fn to_dto(&self) -> berry_protocol::MessageSearchHit {
        berry_protocol::MessageSearchHit {
            session_id: self.session_id.clone(),
            message_id: self.message_id.clone(),
            seq: self.seq,
            role: self.role.clone(),
            snippet: self.snippet.clone(),
            created_at: self.created_at,
            session_tag: self.session_tag.clone(),
            session_title: self.session_title.clone(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct MessageRow {
    pub id: String,
    pub session_id: String,
    pub seq: i64,
    pub local_id: Option<String>,
    pub role: Option<String>,
    pub content: Value,
    pub created_at: i64,
    pub invoked_at: Option<i64>,
    pub delivery_state: String,
    /// The journal seq of the event this row belongs to (0024): the
    /// `message.settled` event for an answer, `turn.started` for a prompt
    /// the runner took, `prompt.queued` for one still waiting. `None` for
    /// rows projected before the column existed / never tied to an event.
    pub event_seq: Option<i64>,
}

/// What became of one prompt row, for the Web to settle a message it is
/// still holding as unconfirmed ([`crate::Store::list_message_states`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageStateRow {
    pub local_id: String,
    pub created_at: i64,
    pub invoked_at: Option<i64>,
    pub delivery_state: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedPromptRow {
    pub queue_id: i64,
    pub session_id: String,
    pub client_message_id: String,
    pub command_id: String,
    pub prompt: String,
    pub cwd: Option<String>,
    /// Validated attachment refs persisted with the queued prompt (F-05).
    pub attachments: Vec<AttachmentRef>,
    pub enqueued_at: i64,
}

/// Auth user row (password hash deliberately absent).
#[derive(Debug, Clone)]
pub struct UserRow {
    pub id: String,
    pub namespace: String,
    pub username: String,
    pub created_at: i64,
}

impl UserRow {
    pub fn to_dto(&self) -> UserDto {
        UserDto {
            id: self.id.clone(),
            username: self.username.clone(),
            namespace: self.namespace.clone(),
            created_at: self.created_at,
        }
    }
}

/// Auth user row including the stored password hash (login verification only).
#[derive(Debug, Clone)]
pub struct UserRowWithHash {
    pub id: String,
    pub namespace: String,
    pub username: String,
    pub password_hash: Option<String>,
    pub created_at: i64,
}

impl UserRowWithHash {
    pub fn without_hash(&self) -> UserRow {
        UserRow {
            id: self.id.clone(),
            namespace: self.namespace.clone(),
            username: self.username.clone(),
            created_at: self.created_at,
        }
    }
}

/// One `devices` row (push-notification registration).
#[derive(Debug, Clone)]
pub struct DeviceRow {
    pub id: String,
    pub user_id: Option<String>,
    /// Namespace the device registered from (native push is scoped to it).
    pub namespace: Option<String>,
    pub platform: String,
    pub push_token: String,
    /// Base64 of the device's 32-byte E2E push key (`berry-push-v1`), when it
    /// registered one. Never returned in API responses.
    pub push_key: Option<String>,
    pub device_id: Option<String>,
    pub created_at: i64,
    pub updated_at: Option<i64>,
}

impl DeviceRow {
    pub fn to_dto(&self) -> DeviceDto {
        DeviceDto {
            id: self.id.clone(),
            user_id: self.user_id.clone(),
            platform: self.platform.clone(),
            push_token: self.push_token.clone(),
            device_id: self.device_id.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

/// One `auth_tokens` row (hashed bearer token metadata).
#[derive(Debug, Clone)]
pub struct TokenRow {
    pub id: String,
    pub subject_kind: String,
    pub subject_id: String,
    pub namespace: Option<String>,
    pub token_hash: String,
    pub scopes: String,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub created_at: i64,
}

/// Aggregated per-session projection state (the `session_state` table),
/// rebuilt from the current-epoch event log in append order.
#[derive(Debug, Clone, Default)]
pub struct SessionStateRow {
    pub session_id: String,
    pub projection: SessionStateProjection,
    pub updated_at: i64,
}

/// One `files` row (metadata only; bytes live in the hub blob store indexed by
/// `sha256` / `storage_key`).
#[derive(Debug, Clone)]
pub struct FileRow {
    pub id: String,
    pub namespace: String,
    pub user_id: Option<String>,
    pub session_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    pub storage_key: Option<String>,
    pub status: String,
    pub purpose: String,
    pub source_machine_id: Option<String>,
    pub title: Option<String>,
    pub expires_at: Option<i64>,
    pub pinned: bool,
    pub metadata: Option<Value>,
    pub created_at: i64,
}

impl FileRow {
    pub fn to_dto(&self) -> FileDto {
        FileDto {
            file_id: self.id.clone(),
            namespace: self.namespace.clone(),
            user_id: self.user_id.clone(),
            session_id: self.session_id.clone(),
            filename: self.filename.clone(),
            mime: self.mime.clone(),
            size: self.size,
            sha256: self.sha256.clone(),
            status: self.status.clone(),
            url: format!("/api/v1/files/{}/content", self.id),
            purpose: Some(self.purpose.clone()),
            source_machine_id: self.source_machine_id.clone(),
            title: self.title.clone(),
            expires_at: self.expires_at,
            pinned: self.pinned,
            metadata: self.metadata.clone(),
            created_at: self.created_at,
        }
    }
}

/// Input for inserting a completed file record.
#[derive(Debug, Clone, Default)]
pub struct NewFile {
    pub id: String,
    pub namespace: String,
    pub user_id: Option<String>,
    pub session_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    pub purpose: String,
    pub source_machine_id: Option<String>,
    pub title: Option<String>,
    pub expires_at: Option<i64>,
    pub metadata: Option<Value>,
}

/// Listing filters for [`crate::Store::list_files`]. `None` namespace = all
/// namespaces (Admin callers).
#[derive(Debug, Clone, Default)]
pub struct FileFilter {
    pub namespace: Option<String>,
    pub session_id: Option<String>,
    pub purpose: Option<String>,
    pub limit: i64,
}

/// One `file_uploads` row (chunked upload session).
#[derive(Debug, Clone)]
pub struct FileUploadRow {
    pub id: String,
    pub namespace: String,
    pub user_id: Option<String>,
    pub session_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size: Option<i64>,
    /// Expected whole-file checksum supplied at init/complete (optional).
    pub sha256: Option<String>,
    pub chunk_size: i64,
    pub total_chunks: Option<i64>,
    pub received_chunks: i64,
    pub received_bytes: i64,
    pub status: String,
    pub purpose: String,
    pub source_machine_id: Option<String>,
    pub title: Option<String>,
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Input for [`crate::Store::insert_file_upload`].
#[derive(Debug, Clone, Default)]
pub struct NewFileUpload {
    pub id: String,
    pub namespace: String,
    pub user_id: Option<String>,
    pub session_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size: Option<i64>,
    pub sha256: Option<String>,
    pub chunk_size: i64,
    pub total_chunks: Option<i64>,
    pub purpose: String,
    pub source_machine_id: Option<String>,
    pub title: Option<String>,
    pub expires_at: Option<i64>,
}

/// One `file_upload_chunks` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadChunkRow {
    pub chunk_index: i64,
    pub size: i64,
    pub sha256: String,
}

/// Cumulative chunk progress after recording a chunk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UploadProgress {
    pub received_chunks: i64,
    pub received_bytes: i64,
}

/// One `session_scratchlist` row (per-session draft).
#[derive(Debug, Clone)]
pub struct ScratchlistRow {
    pub id: String,
    pub session_id: String,
    pub namespace: String,
    pub content: String,
    pub attachments: Vec<AttachmentRef>,
    pub updated_at: i64,
}

impl ScratchlistRow {
    pub fn to_dto(&self) -> ScratchlistDto {
        ScratchlistDto {
            session_id: self.session_id.clone(),
            namespace: self.namespace.clone(),
            content: self.content.clone(),
            attachments: self.attachments.clone(),
            updated_at: self.updated_at,
        }
    }
}

/// Archive filter for `list_sessions_filtered` (`GET /api/v1/sessions?archived=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SessionArchiveFilter {
    /// All sessions regardless of status (default / `archived=all`).
    #[default]
    All,
    /// Only `status = 'archived'` sessions (`archived=true|only`).
    ArchivedOnly,
    /// Only non-archived sessions (`archived=exclude|active`).
    ExcludeArchived,
}

/// Filters for [`crate::Store::list_sessions_filtered`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SessionListFilter {
    pub archived: SessionArchiveFilter,
    /// `Some(true)` = pinned only, `Some(false)` = unpinned only, `None` = all.
    pub pinned: Option<bool>,
}

/// One `session_read_state` row (per-caller read watermark, B-09).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionReadStateRow {
    pub session_id: String,
    pub namespace: String,
    pub reader: String,
    pub user_id: Option<String>,
    pub last_read_seq: i64,
    pub last_read_at: i64,
    /// "Mark unread" choice: unread even when no new content arrived.
    pub manual_unread: bool,
    /// Monotonic version of this caller's read state (bumped by every write).
    pub version: i64,
}

/// Outcome of removing projected message rows (B-04).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MessageDeleteOutcome {
    /// Removed message ids (target + closure rows, ascending by seq/id).
    pub deleted_message_ids: Vec<String>,
    pub deleted_count: u64,
    /// Non-null when the closure expanded beyond the single target row.
    pub expanded_reason: Option<String>,
}

/// Counts removed by [`crate::Store::delete_archived_sessions`] /
/// [`crate::Store::purge_archived_sessions`] (B-08).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ArchivedSessionPurge {
    pub sessions: u64,
    pub events: u64,
    pub event_heads: u64,
    pub messages: u64,
    pub message_search: u64,
    pub session_state: u64,
    pub tool_records: u64,
    pub scratchlists: u64,
    pub drafts: u64,
    pub queue_items: u64,
    pub turn_jobs: u64,
    pub read_states: u64,
    pub deleted_messages: u64,
    pub turns: u64,
    pub commands: u64,
    pub files: u64,
    pub file_uploads: u64,
    pub observations: u64,
}
