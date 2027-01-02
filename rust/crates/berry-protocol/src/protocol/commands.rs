use super::*;

// ---------------------------------------------------------------------------
// File / attachment / scratchlist DTOs (F-01..F-05)
// ---------------------------------------------------------------------------

/// Reference to an uploaded file attached to a prompt, queued prompt or
/// scratchlist entry. Only `fileId` is client-supplied: the hub validates the
/// file (same namespace, same or unbound session) and fills `filename` /
/// `mime` / `size` from the authoritative `files` record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRef {
    pub file_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<i64>,
    /// Set by the hub in the prompt it sends a runner, and nowhere else: a
    /// short-lived bearer token with which that runner fetches the file's
    /// content (`GET /api/v1/files/{fileId}/content`). Never stored, never
    /// shown to a client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub download_token: Option<String>,
}

/// Stored file record returned by `POST /api/v1/files`,
/// `GET /api/v1/files`, `GET /api/v1/files/{id}` and the chunked upload
/// complete endpoint. `url` is the relative content URL
/// (`/api/v1/files/{fileId}/content`).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileDto {
    pub file_id: String,
    pub namespace: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    /// `complete` (the only status persisted in `files`).
    pub status: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub created_at: i64,
}

/// `POST /api/v1/files/{id}/download-ticket` response: short-lived single-file
/// ticket for native browser / mobile downloads without exposing a bearer token.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTicketResponse {
    pub file_id: String,
    pub ticket: String,
    pub expires_at: i64,
    pub download_url: String,
    pub inline_url: String,
}

/// `PATCH /api/v1/files/{id}` request body.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PatchFileRequest {
    #[serde(default)]
    pub pinned: Option<bool>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

/// `POST /api/v1/session-tools/files/deliver` request body.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeliverFileRequest {
    pub file_id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub call_id: Option<String>,
    #[serde(default)]
    pub ttl_seconds: Option<i64>,
    /// `"inline"` | `"card"` (omitted/auto inferred from MIME type).
    #[serde(default)]
    pub display_mode: Option<String>,
    #[serde(default)]
    pub width: Option<u32>,
    #[serde(default)]
    pub height: Option<u32>,
    #[serde(default)]
    pub duration_ms: Option<i64>,
    #[serde(default)]
    pub poster_file_id: Option<String>,
}

/// `POST /api/v1/session-tools/files/{id}/grant` response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileGrantResponse {
    pub file_id: String,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    pub sha256: String,
    pub download_url: String,
    pub download_token: String,
    pub expires_at: i64,
}

/// `GET /api/v1/files` response.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileListResponse {
    pub files: Vec<FileDto>,
}

/// `POST /api/v1/files/{id}/share` request body (P11 Phase 3 scope limits).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreateFileShareRequest {
    /// Link lifetime in seconds. Defaults to 24h; the hub caps it at 7 days.
    #[serde(default, alias = "ttlSeconds")]
    pub expires_in_seconds: Option<i64>,
    /// Optional download cap (`1..=100000`); unlimited when omitted.
    #[serde(default)]
    pub max_downloads: Option<i64>,
}

/// One file share link's metadata. Never carries the plaintext token or its
/// stored hash: the token is returned exactly once at creation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileShareLinkDto {
    pub id: String,
    pub file_id: String,
    pub expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_downloads: Option<i64>,
    pub download_count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<i64>,
    pub created_at: i64,
    /// `active` | `revoked` | `expired` | `exhausted`.
    pub status: String,
}

/// `POST /api/v1/files/{id}/share` response: link metadata plus the one-time
/// plaintext token and its relative public URL (`/s/{token}`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateFileShareResponse {
    pub share: FileShareLinkDto,
    pub token: String,
    pub url: String,
}

/// `DELETE /api/v1/files/{id}/share/{shareId}` response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileShareLinkResponse {
    pub share: FileShareLinkDto,
}

/// `GET /api/v1/files/{id}/shares` response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileShareListResponse {
    pub shares: Vec<FileShareLinkDto>,
}

/// `GET /api/v1/files/{id}/share-audit` response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileShareAuditResponse {
    pub entries: Vec<HubAuditDto>,
}

/// `POST /api/v1/files/uploads` body: initialize a chunked upload. `size` is
/// optional (unknown size uploads accept chunks until `complete`); `sha256`
/// optionally pins the expected whole-file checksum; `sessionId` optionally
/// binds the resulting file to a session.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitFileUploadRequest {
    pub filename: String,
    #[serde(default, alias = "mimeType")]
    pub mime: Option<String>,
    #[serde(default)]
    pub size: Option<i64>,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub purpose: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub ttl_seconds: Option<i64>,
}

/// `POST /api/v1/files/uploads` 201 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitFileUploadResponse {
    pub upload_id: String,
    pub chunk_size: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_chunks: Option<i64>,
    pub max_upload_bytes: i64,
    pub status: String,
}

/// `PUT /api/v1/files/uploads/{id}/chunks/{index}` 200 response. `size` is
/// the byte length of the chunk just accepted; `receivedChunks` /
/// `receivedBytes` are cumulative counters over distinct chunk indexes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadChunkResponse {
    pub upload_id: String,
    pub chunk_index: i64,
    pub size: i64,
    pub received_chunks: i64,
    pub received_bytes: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_chunks: Option<i64>,
}

/// `POST /api/v1/files/uploads/{id}/complete` optional body (an empty body is
/// accepted). `sha256` pins the expected whole-file checksum when the init
/// request did not supply one (both, when present, must agree).
#[derive(Debug, Clone, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CompleteFileUploadRequest {
    #[serde(default)]
    pub sha256: Option<String>,
}

/// `DELETE /api/v1/files/uploads/{id}` (abort) 200 response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AbortFileUploadResponse {
    pub upload_id: String,
    /// Always `"aborted"`.
    pub state: String,
}

/// Per-session scratchlist draft (F-03).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScratchlistDto {
    pub session_id: String,
    pub namespace: String,
    pub content: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
    pub updated_at: i64,
}

/// `GET /api/v1/sessions/{id}/scratchlist` response (`scratchlist: null` when
/// the session has no saved draft yet).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScratchlistResponse {
    #[serde(default)]
    pub scratchlist: Option<ScratchlistDto>,
}

/// `PUT /api/v1/sessions/{id}/scratchlist` body (singleton upsert).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PutScratchlistRequest {
    pub content: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
}

/// A session's draft: what the page's composer keeps for it before it is sent.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DraftDto {
    pub id: String,
    pub session_id: String,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `GET /api/v1/sessions/{id}/drafts` -> `{drafts}`, oldest first.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DraftsResponse {
    pub drafts: Vec<DraftDto>,
}

/// `POST /api/v1/sessions/{id}/drafts` -> 201, and
/// `PATCH /api/v1/sessions/{id}/drafts/{draftId}` -> 200.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct DraftResponse {
    pub draft: DraftDto,
}

/// `POST /api/v1/sessions/{id}/drafts` body. `id` is the caller's own id for
/// the draft (1-64 characters of `[A-Za-z0-9_.:-]`; generated when absent). A
/// draft of the same session that already has it is the answer, 200, so a
/// repeated write changes nothing twice; one of another session -> 409
/// `conflict`. `createdAt` is when the caller wrote
/// it — not after now. `text` at most 256 KiB; `attachments` as a prompt's.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateDraftRequest {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub created_at: Option<i64>,
    #[serde(default)]
    pub attachments: Vec<AttachmentRef>,
}

/// `PATCH /api/v1/sessions/{id}/drafts/{draftId}` body: what to change.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct PatchDraftRequest {
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub attachments: Option<Vec<AttachmentRef>>,
}

// ---------------------------------------------------------------------------
// Bots (G-05): a long-running agent its owner talks to
// ---------------------------------------------------------------------------

/// A field a request may leave out, null, or give: `None` = left as it was.
pub(super) fn double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// A bot, as the owner's page shows it. The shape is the old Web's `Bot`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotDto {
    pub id: String,
    pub name: String,
    /// One or two sentences of what the bot is for; seeded into its first run.
    pub purpose: String,
    pub machine_id: String,
    /// Absolute path on `machineId`: the home chat's working directory.
    pub home_dir: String,
    pub agent: String,
    pub model: Option<String>,
    pub permission_mode: Option<String>,
    /// The session that is the bot.
    pub home_chat_session_id: Option<String>,
    /// `creating` | `active` | `paused` | `archived` | `failed`.
    pub state: String,
    /// Why the bot is `failed`.
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotCountsDto {
    /// Items waiting on the owner, plus unanswered requests in the home chat
    /// and its workers.
    pub needs_you: i64,
    pub working: i64,
    /// Sessions working for the bot (workers of open items, awaited children).
    pub workers: i64,
}

/// `GET /api/v1/bots…` — a bot with what the page's list shows beside it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotSummaryDto {
    #[serde(flatten)]
    pub bot: BotDto,
    pub machine_online: bool,
    pub home_chat_active: bool,
    pub counts: BotCountsDto,
}

/// `POST /api/v1/bots` body.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotRequest {
    pub name: String,
    #[serde(default)]
    pub purpose: Option<String>,
    pub machine_id: String,
    /// Defaults to `~/.berry-bot/bots/<slug>`; `~` is resolved on the machine.
    #[serde(default)]
    pub home_dir: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<String>,
}

/// `PATCH /api/v1/bots/{botId}` body: what may change after creation.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotRequest {
    #[serde(default)]
    pub purpose: Option<String>,
    #[serde(default)]
    pub paused: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotListResponse {
    pub bots: Vec<BotSummaryDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotResponse {
    pub bot: BotSummaryDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotDeletedResponse {
    pub ok: bool,
}

/// A structured question the bot puts to its owner.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotAskOptionDto {
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemAskDto {
    pub question: String,
    /// Absent: the owner answers in their own words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<BotAskOptionDto>>,
    /// Index into `options` the bot recommends, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recommended: Option<i64>,
}

/// One item of a bot's ledger, as the owner's page shows it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemDto {
    pub id: String,
    pub bot_id: String,
    /// The bot chat that owns the item (today: always the home chat).
    pub session_id: String,
    /// What owner and bot refer to the item by, unique within the bot.
    pub number: i32,
    pub title: String,
    /// `planned` | `working` | `waiting` | `needs_you` | `done` | `canceled`.
    pub status: String,
    pub detail: String,
    /// Present while the item is a question for the owner.
    pub ask: Option<BotItemAskDto>,
    /// Hide the item until then.
    pub snoozed_until: Option<i64>,
    /// The worker session doing this item, if any.
    pub worker_session_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `POST /api/v1/bots/{botId}/items` body. A bot's call names the session it
/// runs in (`fromSessionId`), so the hub can check it is the home chat; the
/// owner's page does not send it.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct CreateBotItemRequest {
    pub title: String,
    #[serde(default)]
    pub detail: Option<String>,
    /// `planned` | `working` | `waiting`: asking the owner is the ask route.
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub worker_session_id: Option<String>,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// `PATCH /api/v1/bots/{botId}/items/{itemId}` body.
#[derive(Debug, Clone, Serialize, Deserialize, Default, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBotItemRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub snoozed_until: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub worker_session_id: Option<Option<String>>,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// `POST /api/v1/bots/{botId}/items/{itemId}/ask` body: puts the item to the
/// owner. Bot only.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemAskRequest {
    pub question: String,
    #[serde(default)]
    pub options: Option<Vec<BotAskOptionDto>>,
    #[serde(default)]
    pub recommended: Option<i64>,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// `POST /api/v1/bots/{botId}/items/{itemId}/comments` body. An owner's
/// answer moves the item back to `working` and is relayed into the home chat.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemCommentRequest {
    pub text: String,
    #[serde(default)]
    pub from_session_id: Option<String>,
}

/// One line of an item's log.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemEventDto {
    pub id: i64,
    pub item_id: String,
    pub seq: i32,
    /// `created` | `status` | `comment` | `ask` | `answered` | `linked` | `unlinked` | `updated`.
    pub kind: String,
    /// `bot` | `user` | `system`.
    pub actor: String,
    pub text: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemResponse {
    pub item: BotItemDto,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<BotItemEventDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemListResponse {
    pub items: Vec<BotItemDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotItemEventsResponse {
    pub events: Vec<BotItemEventDto>,
}

/// Everything waiting on the owner: approvals and other pending requests
/// first, then the bot's questions.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[non_exhaustive]
pub enum NeedsYouEntryDto {
    /// A worker's unanswered permission or question request.
    Request {
        session_id: String,
        request_id: String,
        tool: String,
        created_at: Option<i64>,
    },
    /// An item the bot put to the owner.
    Question {
        item_id: String,
        number: i32,
        title: String,
        ask: BotItemAskDto,
        worker_session_id: Option<String>,
        updated_at: i64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NeedsYouResponse {
    pub entries: Vec<NeedsYouEntryDto>,
}

/// A session working for the bot: attached to an item, or awaited by a receipt.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotWorkerDto {
    pub session_id: String,
    pub name: Option<String>,
    pub active: bool,
    pub thinking: bool,
    pub pending_requests: i64,
    /// Number of the item the worker is attached to, if any.
    pub item_number: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotWorkersResponse {
    pub workers: Vec<BotWorkerDto>,
}

/// `POST /api/v1/sessions/{childId}/receipts`: tell `parentSessionId` when
/// this session ends the turn its message `taskLocalId` started.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterSessionReceiptRequest {
    pub parent_session_id: String,
    pub task_local_id: String,
    /// `turn_end`.
    pub kind: String,
}

/// A receipt. `state` is `pending` | `delivering` | `delivered` | `failed` | `expired`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionReceiptDto {
    pub id: String,
    pub child_session_id: String,
    pub parent_session_id: String,
    pub task_local_id: String,
    pub kind: String,
    pub state: String,
    pub created_at: i64,
    pub delivered_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisterSessionReceiptResponse {
    pub receipt: SessionReceiptDto,
}

/// What a runner said it can do, from `runner.hello`'s `capabilities`.
/// Unknown fields (from a newer runner) are kept in `extra` and go out again
/// unchanged, so mixed versions tolerate each other.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", default)]
pub struct RunnerCapabilities {
    /// The agents this runner can run; `None` when it did not say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<Vec<String>>,
    #[serde(skip_serializing_if = "is_false")]
    pub streaming: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub terminal: bool,
    /// This runner can have its agent setups and keys read (`hub.collect`).
    #[serde(skip_serializing_if = "is_false")]
    pub model_setup: bool,
    /// This runner answers `hub.gateway.configure`: its embedded model
    /// gateway's routes can be pushed from the hub without a restart.
    #[serde(skip_serializing_if = "is_false")]
    pub gateway_routes: bool,
    /// This runner answers `hub.local`.
    #[serde(skip_serializing_if = "is_false")]
    pub local_reads: bool,
    /// This runner can take a prompt into a running turn (`hub.steer`).
    #[serde(skip_serializing_if = "is_false")]
    pub steer: bool,
    /// The agents whose adapter can put a prompt into a running turn
    /// (`hub.steer`): e.g. `codex`, `dsh`, `pi`. The hub asks `hub.steer`
    /// only for a session of one of these (∩ its flavor registry capability).
    /// `None` from an older runner: only DSH's steer endpoint ever worked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steering_agents: Option<Vec<String>>,
    /// Model calls handed to this runner may carry a zstd-packed body.
    #[serde(skip_serializing_if = "is_false")]
    pub relay_body_zstd: bool,
    /// This runner opens a separate `/ws/v1/runner-relay` WebSocket for
    /// model-relay traffic (`2.2-W1-04`): `hub.relay_open`,
    /// `hub.relay_req_chunk`, `hub.relay_abort`, `hub.relay_pause`,
    /// `hub.relay_resume`, `runner.relay_chunk`, `runner.relay_end` and
    /// `runner.relay_failed` travel there instead of on the control
    /// connection, so large relay frames cannot starve control frames.
    #[serde(skip_serializing_if = "is_false")]
    pub separate_relay_ws: bool,
    /// This runner can install a signed `tar.zst` package carrying both
    /// `berry-runner` and its matching `berry` CLI into an A/B slot (`P12`).
    #[serde(skip_serializing_if = "is_false")]
    pub ota_tar_zstd: bool,
    /// Fingerprints (lowercase 64-hex SHA-256 of the SPKI DER public key) of
    /// every OTA manifest signing key this runner accepts (`2.2-W2-02`):
    /// the embedded legacy key plus any transition/rotation key it carries.
    /// Absent on runners that predate dual-key rotation; such a runner only
    /// verifies the legacy embedded key. Hub uses this declaration to avoid
    /// sending a build whose signed manifest no signature on the runner can
    /// verify.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ota_pubkeys: Option<Vec<String>>,
    /// This runner sends an `accepted` receipt when it takes a prompt and
    /// keeps the message `sent` until then.
    #[serde(skip_serializing_if = "is_false")]
    pub accepted_receipt: bool,
    /// This runner sends `runner.spool_drained` once its offline spool has
    /// been replayed after `runner.hello`, so the hub settles the turns it no
    /// longer runs without waiting a fixed delay.
    #[serde(skip_serializing_if = "is_false")]
    pub spool_drained: bool,
    /// How many turns this runner executes at once. When present, the hub
    /// owns machine-wide admission: it keeps prompts in its durable queue
    /// while these slots are full instead of handing over a prompt that would
    /// wait invisibly in the runner. Absent on runners that predate hub
    /// admission (and on an unlimited runner, where `None` means no limit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrent_turns: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    /// Capabilities this build of the hub does not know.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

pub(super) fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerHello {
    pub machine_id: String,
    #[serde(default)]
    pub runner_version: Option<String>,
    #[serde(default)]
    pub capabilities: Option<RunnerCapabilities>,
    #[serde(default)]
    pub namespace: Option<String>,
    /// The turns this runner is running right now, for a hub that lost track
    /// of them (it restarted) or that cleared them when the connection
    /// dropped: a turn outlives the connection it was dispatched on, and the
    /// hub must keep queuing prompts behind it. Absent on a runner that
    /// cancels its turns when the connection drops, and ignored by a hub
    /// that knows nothing of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_turns: Option<Vec<RunnerActiveTurn>>,
    /// Sessions that still have a background task running on this runner even
    /// with no turn on them: a warm agent process keeps its jobs across turns,
    /// so a hub must not tombstone them just because a reconnect does not name
    /// a turn for them. Absent on a runner that keeps no such work, and
    /// ignored by a hub that knows nothing of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background_sessions: Option<Vec<String>>,
    /// This runner makes model calls for the hub (`hub.relay_open`): the ones
    /// to a gateway the hub itself cannot reach. Absent on a runner that
    /// cannot, and ignored by a hub that knows nothing of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relays_model_calls: Option<bool>,
    /// A/B runtime identity (`P12`): the disk slot this process runs from
    /// (`a` | `b`). Absent on legacy single-binary runners.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    /// Monotonic generation of this runtime slot: a newer generation may only
    /// supersede an older one, and a draining generation reconnecting after a
    /// hub restart presents its own (older) generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    /// `active` | `candidate` | `draining` (`P12`). Absent means `active`
    /// (legacy runners replace the machine connection as before).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
}

/// One turn a runner reports in [`RunnerHello::active_turns`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerActiveTurn {
    pub session_id: String,
    pub turn_id: String,
    /// Wall-clock ms when the turn started on the runner.
    pub started_at_ms: i64,
    /// The hub's message the turn runs, when it runs a prompt: so that a hub
    /// which hears of the turn only now still notes when the agent took it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_message_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerEventBatch {
    pub events: Vec<crate::event::BerryEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerCommandReceipt {
    pub command_id: String,
    /// `accepted` | `applied` | `rejected` | `failed` | `duplicate`
    pub state: String,
    #[serde(default)]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientSubscribeParams {
    pub session_id: String,
    #[serde(default)]
    pub after: Option<crate::records::EventCursor>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubEventNotification {
    pub session_id: String,
    pub event: crate::event::BerryEvent,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubSnapshotRequired {
    pub session_id: String,
    pub reason: String,
}

/// `client.subscribe` for a scope rather than for one session: the sessions
/// of a namespace (`scope: "namespace"`). An administrator that names no
/// namespace is told of every namespace's; another caller is told only of its
/// own, whichever it names.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ClientSubscribeScopeParams {
    pub scope: String,
    #[serde(default)]
    pub namespace: Option<String>,
}

/// `hub.sessions.changed`: the sessions of the subscriber's scope whose row
/// in a session list changed since the last such notice, and how — a turn
/// began or ended, a title, a pin, a prompt, the session itself made or
/// removed. The client reads their rows again.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubSessionsChanged {
    pub sessions: Vec<SessionListChange>,
}

/// `hub.bots.changed` (hub -> client): the bots a scope's pages show changed.
/// Sent to the pages subscribed to the bots' namespace a moment after the
/// changes, each bot once, with the items of its ledger that changed (none
/// named when the bot itself changed — made, paused, archived, its counts).
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubBotsChanged {
    pub changes: Vec<BotChange>,
}

/// One bot's change.
#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct BotChange {
    pub bot_id: String,
    /// The bot's home chat.
    pub session_id: String,
    pub item_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionListChange {
    pub session_id: String,
    pub reasons: Vec<String>,
}

// ---------------------------------------------------------------------------
// Terminal / PTY channel (client WS `/ws/v1/terminal` + runner terminal cmds)
// ---------------------------------------------------------------------------

/// `terminal.open` params (client -> hub). `terminalId` is generated by the
/// hub (`term_...`) when omitted; `cols`/`rows` must be >= 1. `cwd` falls back
/// to the session's `cwd`, then the runner's configured cwd; `shell` falls
/// back to the runner's `$SHELL`, then `/bin/sh`.
///
/// Binary payloads on the terminal channel (`data` on input/output frames)
/// are standard base64 (RFC 4648 alphabet, padded, no line breaks).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenParams {
    #[serde(default)]
    pub terminal_id: Option<String>,
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    /// Come back to the terminal this caller left on the session — one no
    /// page is attached to now — instead of opening a new one; its recent
    /// output follows `terminal.opened`. Nothing to come back to: a new one.
    #[serde(default)]
    pub reattach: bool,
}

/// `terminal.input` params (client -> hub). `data` is base64-encoded raw
/// bytes to write to the PTY master.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalInputParams {
    pub terminal_id: String,
    /// Base64-encoded raw input bytes.
    pub data: String,
}

/// `terminal.resize` params (client -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalResizeParams {
    pub terminal_id: String,
    pub cols: u16,
    pub rows: u16,
}

/// `terminal.close` params (client -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalCloseParams {
    pub terminal_id: String,
}

/// `terminal.opened` notification (hub -> client). Sent as soon as the open
/// command is queued to the runner; `shell` echoes the requested shell (null
/// when the runner default is used).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpened {
    pub terminal_id: String,
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub shell: Option<String>,
    /// An existing terminal was reattached; what it wrote while nobody
    /// watched follows as `terminal.output`, oldest first.
    #[serde(default)]
    pub reattached: bool,
}

/// `terminal.output` notification (hub -> client). `data` is base64-encoded
/// raw PTY bytes (standard alphabet, padded, no line breaks; the runner
/// chunks output at <= 16 KiB raw bytes per frame).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutput {
    pub terminal_id: String,
    /// Base64-encoded raw output bytes.
    pub data: String,
}

/// `terminal.exit` notification (hub -> client). `exitCode` / `signal` are
/// null when unknown (e.g. the hub synthesizes an exit for `terminal.close`
/// or a runner disconnect).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExit {
    pub terminal_id: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub signal: Option<String>,
    /// Why the PTY closed when it was not the process itself (`runtime_upgraded`
    /// on an A/B cutover); clients reconnect on the new active generation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// `terminal.error` notification (hub -> client). `code` is one of
/// `invalid_frame`, `session_not_found`, `runner_unavailable`,
/// `terminal_exists`, `terminal_not_found`, `terminal_failed` (runner
/// reported a spawn/write/resize failure) or `internal_error`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TerminalError {
    #[serde(default)]
    pub terminal_id: Option<String>,
    pub code: String,
    pub message: String,
}

/// `hub.command.terminal_open` params (hub -> runner).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalOpenParams {
    pub terminal_id: String,
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
}

/// `runner.terminal_output` notification params (runner -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalOutput {
    pub terminal_id: String,
    /// Base64-encoded raw output bytes.
    pub data: String,
}

/// `runner.terminal_exit` notification params (runner -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalExit {
    pub terminal_id: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub signal: Option<String>,
}

/// `runner.terminal_error` notification params (runner -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerTerminalError {
    pub terminal_id: String,
    pub message: String,
}

/// `hub.relay_open` params (hub -> runner): a model call to make on the
/// hub's behalf, to a gateway the hub itself cannot reach — sent exactly as
/// the hub would have sent it, the gateway's key already where the gateway
/// reads it. The runner answers `RunnerRelayHead`, then the gateway's bytes
/// in `runner.relay_chunk` frames and `runner.relay_end`; a call that
/// cannot be made is answered with an error. The body is text (`body`) when
/// it is valid UTF-8, else base64 (`bodyB64`); neither for a bodyless call.
/// To a runner that said so in its capabilities (`relayBodyZstd`) a large
/// body comes compressed instead, alone: zstd, base64 (`bodyZstdB64`). A
/// model call's body is megabytes of text that packs many times over, and
/// the hop to the machine is the slow one.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayOpenParams {
    pub call_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_b64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_zstd_b64: Option<String>,
    /// Number of `hub.relay_req_chunk` frames sent for this call, when the
    /// body travelled chunked. The runner refuses the call unless exactly
    /// this many chunks arrived and reassembled to `body_sha256`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_count: Option<u32>,
    /// Lowercase hex SHA-256 of the complete reassembled body when the body
    /// travelled chunked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_sha256: Option<String>,
}

/// From how large a body on the hop to a machine is worth compressing.
pub const RELAY_COMPRESS_ABOVE_BYTES: usize = 32 * 1024;
/// Maximum raw chunk size per `hub.relay_req_chunk` WebSocket frame (2 MiB raw
/// -> ~2.67 MiB base64, safely under the 8 MiB WS frame limit).
pub const RELAY_REQ_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Hard cap on total reassembled chunked request body size (matches gateway 32 MiB cap).
pub const MAX_RELAY_REASSEMBLED_BYTES: usize = 32 * 1024 * 1024;

/// `hub.relay_req_chunk` params (hub -> runner, Berry 2.1 `2.1-W2-02`): carries
/// one ordered base64 slice of a `> 6 MiB` multimodal request body before
/// `hub.relay_open` fires the upstream call.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayReqChunkParams {
    pub call_id: String,
    pub seq: u32,
    pub data_b64: String,
    #[serde(default)]
    pub last: bool,
}

/// The answer to `hub.relay_open` (runner -> hub): the head of what the
/// gateway answered. The headers are those the hub may pass back (the runner
/// leaves out what belongs to its own hop).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayHead {
    pub status: u16,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

/// `hub.relay_abort` params (hub -> runner).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayAbortParams {
    pub call_id: String,
}

/// `runner.upgrade` params (hub -> runner): the build of the runner this
/// machine is brought to.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerUpgradeParams {
    /// The hub's id of the build — also what it is fetched under.
    pub build_id: String,
    /// What the one who put the build on the hub called it.
    #[serde(default)]
    pub version: Option<String>,
    /// The executable's SHA-256, hex: what the fetched bytes must hash to.
    pub sha256: String,
    /// The executable's size in bytes: what is fetched may not be larger.
    pub size: i64,
    /// When the build content is a signed `tar.zst` package instead of a
    /// bare executable: the package archive's SHA-256 and size. `sha256` /
    /// `size` keep describing the runner executable inside the package.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_size: Option<i64>,
    /// A bearer token the runner fetches the build with, good for a while.
    pub download_token: String,
}

/// `runner.upgrade` result (runner -> hub).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerUpgradeResult {
    /// `restarting`: the build is in place of the runner's own and the runner
    /// is about to end so that what runs it starts the new one; `staged`: in
    /// place beside it, put to use when nothing is running; `current`: the
    /// runner already is this build; `candidate_booting` (`P12`): the build is
    /// installed in the inactive A/B slot and a candidate process is starting.
    pub state: String,
    /// The SHA-256 of the build the runner ran before, hex.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_sha256: Option<String>,
    /// The SHA-256 of the build in place now, hex.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// A/B slot the candidate was installed in (`a` | `b`), when `P12` is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    /// Generation the candidate boots with, when `P12` is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
}

/// `hub.cutover` params (hub -> candidate runner, `P12`): switch the disk
/// `current` link to this slot and enter the confirmation window.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubCutoverParams {
    /// The slot the candidate runs from (`a` | `b`).
    pub slot: String,
    /// The monotonic generation being promoted.
    pub generation: u64,
}

/// `hub.cutover` result (candidate runner -> hub).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubCutoverResponse {
    pub ok: bool,
    pub active_slot: String,
    pub active_generation: u64,
}

/// `hub.drain` params (hub -> retiring runner notification).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HubDrainParams {
    /// Why this generation is being retired (`runtime_upgraded` by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The generation that took over, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub successor_generation: Option<u64>,
}

/// `runner.relay_chunk` notification params (runner -> hub): base64 bytes of
/// the gateway's answer, in order.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayChunk {
    pub call_id: String,
    pub data: String,
}

/// `runner.relay_end` notification params (runner -> hub): the gateway's
/// answer is over, whole.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayEnd {
    pub call_id: String,
}

/// `runner.relay_failed` notification params (runner -> hub): the answer
/// broke before it was over.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RunnerRelayFailed {
    pub call_id: String,
    pub message: String,
}
