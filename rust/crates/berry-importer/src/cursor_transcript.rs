//! Cursor local session importer (M3 K-04: Parity K-04).
//!
//! Imports Cursor conversations from the on-disk stores the legacy TypeScript
//! code (`hub/src/cursor/cursorLegacyMigrator.ts`,
//! `cli/src/modules/common/cursorImportSessions.ts`,
//! `cli/src/cursor/cursorChatStoreStatus.ts`) discovers, plus the Cursor
//! desktop `state.vscdb` composer/bubble projection, into the Berry MySQL
//! store with the same session / message / replay-event semantics as
//! [`crate::claude_transcript`], [`crate::opencode_transcript`],
//! [`crate::pi_transcript`] and [`crate::import`].
//!
//! ## On-disk storage
//!
//! The legacy TS code treats Cursor's chat store as an opaque SQLite blob
//! store: it locates `store.db` files but never decodes conversation content.
//! This importer reads the same locations, with the real blob structure
//! documented by the Cursor CLI's chat store:
//!
//! 1. **Legacy chat store** `~/.cursor/chats/<md5(workspacePath)>/<uuid>/store.db`
//!    (TS `listLegacyChatStoreCandidates` / `findLegacyChatStore`).
//! 2. **ACP chat store** `~/.cursor/acp-sessions/<uuid>/store.db` (plus
//!    `meta.json` sidecar carrying `cwd`, `title`, `createdAtMs`,
//!    `updatedAtMs`). TS prefers the ACP store over a legacy store with the
//!    same uuid.
//! 3. **Desktop state DB** `<User>/globalStorage/state.vscdb` and
//!    `<User>/workspaceStorage/<hash>/state.vscdb`:
//!    * `cursorDiskKV(key, value)` rows: `composerData:<composerId>` (one
//!      composer conversation), `bubbleId:<composerId>:<bubbleId>` (the
//!      panel's bubble projection: `type` 1 = user, 2 = assistant, `text`,
//!      `thinking` / `allThinkingBlocks`, `toolFormerData`), `agentKv:blob:<hex>`
//!      (the same content-addressed blobs as the CLI store),
//!      `agentKv:checkpoint:<composerId>` (hex root blob id).
//!    * `ItemTable(key, value)` rows: `composer.composerData` (workspace
//!      composer list) and `workbench.panel.aichat.view.aichat.chatdata`
//!      (older Chat panel history tabs).
//!
//! `<store>` passed to the CLI may be the Cursor config root (`~/.cursor`),
//! a `User` directory (`~/Library/Application Support/Cursor/User` on macOS,
//! `~/.config/Cursor/User` on Linux), its parent (`.../Cursor`), or a single
//! `store.db` / `state.vscdb` file. Nothing found -> error.
//!
//! ### Chat store (`store.db`) format
//!
//! ```sql
//! CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);
//! CREATE TABLE meta  (key TEXT PRIMARY KEY, value TEXT);
//! ```
//!
//! `meta` carries one record whose value is either raw JSON or lowercase hex
//! of UTF-8 JSON (both accepted, mirroring TS `decodeMetaValue`):
//! `agentId`, `latestRootBlobId`, `name`, `createdAt`, `lastUsedModel`,
//! `subagentInfo`. The root blob decodes as protobuf
//! `agent.v1.ConversationStateStructure`: field 1 = ordered prompt-message
//! blob ids, field 8 = turns (step blobs with `ToolCall` fields
//! `tool_call_id`=57 / `started_at_ms`=59 / `completed_at_ms`=60,
//! `AssistantMessage` `started_at_ms`=2, `UserMessage` `started_at_ms`=25),
//! field 9 = workspace URIs, field 26 = start time (ms). Prompt messages are
//! JSON blobs in the shape the model saw (`role` `system|user|assistant|tool`,
//! `content` string or parts). A prompt `user` string is a harness context
//! item and is skipped; a prompt `user` parts turn carries the person's words
//! inside `<user_query>...</user_query>`. `assistant` parts carry text and
//! `tool-call` parts; `tool` parts carry `tool-result` parts with
//! `providerOptions.cursor.highLevelToolCallResult.output` typed outcomes.
//! The desktop `state.vscdb` `agentKv:blob:*` rows reuse this exact decoder.
//!
//! ### Desktop bubble format (`state.vscdb`)
//!
//! `bubbleId:<composerId>:<bubbleId>` JSON: `type` 1 (user) / 2 (assistant),
//! `text`, `thinking` / `allThinkingBlocks`, `toolFormerData`
//! (`name`, `params`, `result`, `status`, `toolCallId`, `error`),
//! `toolResults`, `createdAt`. `codeBlocks` and error bubbles are ignored
//! with aggregated warnings.
//!
//! ## Projection rules
//!
//! * Session id = native id (`<uuid>` dir name for chat stores, `composerId`
//!   for desktop composers, tab/chat id for Chat panel tabs). Ids longer than
//!   64 chars are hashed to `cu_<32hex>` with a warning.
//! * `title` = explicit title (`meta.json.title`, `meta.name` /
//!   `composerData.name` unless it is Cursor's default `New Agent`), else the
//!   first user text truncated to 80 chars.
//! * `cwd` = `meta.json.cwd`, root workspace URI, or composer
//!   `workspaceIdentifier.uri.fsPath` / workspace `workspace.json` folder.
//! * `model` = `meta.lastUsedModel` or `modelConfig.modelName`.
//! * **user text** -> `messages` row (`role = "user"`).
//! * **assistant text** -> `messages` row (`role = "assistant"`) +
//!   `message.settled`.
//! * **thinking** -> `thinking.settled` (no `messages` row, like the other
//!   local-transcript importers).
//! * **tool calls** -> `tool.started` + `tool.completed` / `tool.failed`
//!   (`tool.started` only while a call is still pending). Tool kinds:
//!   `read_file`/`ReadFile`/`Read` -> Read,
//!   `edit_file`/`reapply`/`edit`/`StrReplace`/`ApplyPatch`/`write` -> Edit,
//!   `run_terminal_cmd`/`Shell`/`bash` -> Execute,
//!   `grep_search`/`codebase_search`/`file_search`/`Grep`/`Glob` -> Search,
//!   `web_search`/`web_fetch`/`WebFetch` -> Fetch,
//!   `Subagent`/`Task` -> Subagent, anything else Other.
//! * Timestamps are normalised seconds -> milliseconds (values below
//!   `1_000_000_000_000` are seconds); ISO-8601 strings are parsed.
//! * Message id = `cum_<32hex>` = sha256(session_id, item_key); `local_id` =
//!   `cursor:<session_id>:<bubble id / message id>` (dropped to NULL when
//!   longer than 128 chars or duplicated).
//! * Event ids are derived with `berry_protocol::derive_event_id` from
//!   `(session_id, native_item_id, event_type)`, so a re-run dedupes every
//!   event. All events are history: `origin = replay`, `source.kind = agent`,
//!   `source.agent = "cursor"`, `source.backend = "cursor-transcript"`,
//!   `turn_id = None`, transcript events use `channel = transcript`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use berry_protocol::{
    BERRY_EVENT_SCHEMA_VERSION, BerryEvent, BerryEventPayload, Channel, EventIdInput, EventSource,
    Origin, SourceKind, StreamRef, ToolCallRecord, ToolKind, ToolStatus, derive_event_id,
};
use berry_store::{NewMessage, Store};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::decode::{join_parts, non_empty, output_preview, tool_result_output, truthy};
use crate::import::{
    ImportedSessionFields, MAX_AGENT, MAX_CWD, MAX_ID, MAX_LOCAL_ID, MAX_MODEL, MAX_TITLE,
    ensure_imported_session, fit_optional, record_event_outcomes,
    restore_imported_session_updated_at,
};
use crate::{ImportError, ImportReport};

/// `source.agent` stamped on every imported Cursor event.
pub const CURSOR_AGENT: &str = "cursor";
/// `source.backend` stamped on every imported Cursor event.
pub const CURSOR_BACKEND: &str = "cursor-transcript";

const MAX_TITLE_TEXT_CHARS: usize = 80;
const CURSOR_SESSION_HASH_PREFIX: &str = "cu";
const CURSOR_MESSAGE_HASH_PREFIX: &str = "cum";
const CURSOR_DEFAULT_COMPOSER_NAME: &str = "New Agent";

/// Which on-disk Cursor store a session was read from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CursorStoreKind {
    /// `~/.cursor/chats/<workspaceHash>/<uuid>/store.db`.
    Legacy,
    /// `~/.cursor/acp-sessions/<uuid>/store.db` (+ `meta.json`).
    Acp,
    /// Cursor desktop `state.vscdb` composer rows (`cursorDiskKV`).
    StateDb,
    /// Cursor desktop `ItemTable` Chat panel history
    /// (`workbench.panel.aichat.view.aichat.chatdata`).
    ChatData,
    #[default]
    Unknown,
}

impl CursorStoreKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Legacy => "legacy",
            Self::Acp => "acp",
            Self::StateDb => "state_vscdb",
            Self::ChatData => "chatdata",
            Self::Unknown => "unknown",
        }
    }
}

/// One discovered SQLite store under a Cursor data root.
#[derive(Debug, Clone)]
pub struct CursorStoreCandidate {
    /// Path to the SQLite file (`store.db` or `state.vscdb`).
    pub path: PathBuf,
    pub kind: CursorStoreKind,
    /// `<workspace-hash>` drawer name for legacy `chats/<wsh>/<uuid>` stores.
    pub workspace_hash: Option<String>,
    /// `meta.json` sidecar beside the store (chat stores only).
    pub sidecar_meta_path: Option<PathBuf>,
    /// Workspace folder path read from the sibling `workspace.json` for
    /// `workspaceStorage/<hash>/state.vscdb`.
    pub workspace_cwd: Option<String>,
    /// Session id hint from the directory layout (`<uuid>` for chat stores).
    pub session_id_hint: Option<String>,
}

/// Result of [`scan_cursor_sessions`].
#[derive(Debug, Clone, Default)]
pub struct CursorScanResult {
    /// Every SQLite file the importer will read (sorted by path).
    pub files: Vec<PathBuf>,
    /// Detailed candidates in the same order as `files`.
    pub candidates: Vec<CursorStoreCandidate>,
    /// Discovery diagnostics (skipped / ambiguous candidates).
    pub warnings: Vec<String>,
}

/// Per-session parsing counters (diagnostics + tests).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CursorSessionStats {
    /// Prompt-message blobs / JSON messages seen.
    pub prompt_messages: u64,
    /// Blobs read for a legacy/desktop conversation.
    pub blobs_read: u64,
    /// Blobs whose JSON/protobuf did not decode.
    pub bad_blobs: u64,
    /// Prompt messages with an unsupported role.
    pub ignored_prompt_messages: u64,
    /// User context items (`<user_info>`, rules, ...) skipped.
    pub context_items: u64,
    /// Desktop bubbles / inline chat messages seen.
    pub bubbles: u64,
    /// Bubbles whose value was not a JSON object or failed to parse.
    pub malformed_bubbles: u64,
    /// Bubbles with an unsupported/missing role type.
    pub ignored_bubbles: u64,
    /// Bubbles carrying `codeBlocks` (ignored).
    pub code_blocks_ignored: u64,
    /// Bubbles carrying a non-empty `error` field (ignored).
    pub error_bubbles: u64,
    /// Projected user messages.
    pub user_messages: u64,
    /// Projected assistant messages.
    pub assistant_messages: u64,
    /// `thinking.settled` events emitted.
    pub thinking_events: u64,
    /// `tool.started` events emitted.
    pub tool_starts: u64,
    /// `tool.completed` events emitted.
    pub tool_completions: u64,
    /// `tool.failed` events emitted.
    pub tool_failures: u64,
    /// Tool call sites without a native id (synthetic ids used).
    pub missing_tool_ids: u64,
    /// Tool result parts that named no pending tool call.
    pub unpaired_tool_results: u64,
    /// Events dropped because the derived event id was already emitted.
    pub duplicate_events: u64,
}

/// One projected `messages` row extracted from a Cursor store.
#[derive(Debug, Clone, PartialEq)]
pub struct CursorProjectedMessage {
    pub id: String,
    pub role: String,
    pub seq: i64,
    pub local_id: Option<String>,
    pub content: Value,
    pub created_at: i64,
}

/// One parsed Cursor session (one composer / chat store / chat tab).
#[derive(Debug, Clone)]
pub struct CursorTranscript {
    pub path: PathBuf,
    pub kind: CursorStoreKind,
    /// Session id before hashing (dir name / composerId / tab id).
    pub raw_session_id: String,
    /// Session id actually imported (<=64 chars; hashed when too long).
    pub session_id: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub model: Option<String>,
    pub metadata: Value,
    pub messages: Vec<CursorProjectedMessage>,
    /// Replay events in transcript order (ids deterministic; store assigns seq).
    pub events: Vec<BerryEvent>,
    pub created_at: i64,
    pub updated_at: i64,
    pub warnings: Vec<String>,
    pub stats: CursorSessionStats,
}

/// Result of [`parse_cursor_transcripts`].
#[derive(Debug, Clone, Default)]
pub struct CursorParseResult {
    /// SQLite files discovered and read.
    pub files_total: usize,
    /// Parsed, de-duplicated sessions sorted by session id.
    pub sessions: Vec<CursorTranscript>,
    /// Aggregated diagnostics.
    pub warnings: Vec<String>,
}

/// Default Cursor root used by the CLI when `--store` is omitted:
/// `$CURSOR_CONFIG_DIR`, else `$CURSOR_DATA_DIR`, else an existing `~/.cursor`,
/// else the platform Cursor `User` directory.
pub fn default_cursor_root() -> PathBuf {
    for var in ["CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR"] {
        if let Ok(value) = std::env::var(var) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return PathBuf::from(trimmed);
            }
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    let dot_cursor = home.join(".cursor");
    if dot_cursor.is_dir() {
        return dot_cursor;
    }
    let user_dir = cursor_user_data_dir(&home);
    if user_dir.is_dir() {
        return user_dir;
    }
    dot_cursor
}

fn cursor_user_data_dir(home: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        home.join("Library")
            .join("Application Support")
            .join("Cursor")
            .join("User")
    } else if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
            .join("Cursor")
            .join("User")
    } else if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        let trimmed = xdg.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("Cursor").join("User");
        }
        home.join(".config").join("Cursor").join("User")
    } else {
        home.join(".config").join("Cursor").join("User")
    }
}

fn is_safe_cursor_session_id(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn file_mtime_ms(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Discovery / scanning
// ---------------------------------------------------------------------------

/// Scan a Cursor data root and return every chat-store / state-DB candidate.
///
/// `root` may be `~/.cursor`, a Cursor `User` directory
/// (`.../Cursor/User`), its parent (`.../Cursor`), or a single `store.db` /
/// `state.vscdb` file. Legacy chat stores that are ambiguous (same session id
/// in 2+ workspace-hash drawers) or shadowed by an ACP store are skipped with
/// a warning, mirroring the legacy TS migrator rules. Returns an error when
/// the root does not exist or contains no Cursor stores.
pub fn scan_cursor_sessions(root: &Path) -> Result<CursorScanResult, ImportError> {
    let meta = std::fs::metadata(root).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ImportError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("cursor store root not found: {}", root.display()),
            ))
        } else {
            ImportError::Io(err)
        }
    })?;
    if !meta.is_dir() && !meta.is_file() {
        return Err(ImportError::Runtime(format!(
            "cursor store root is not a directory: {}",
            root.display()
        )));
    }

    let mut warnings: Vec<String> = Vec::new();
    let mut candidates: Vec<CursorStoreCandidate> = Vec::new();
    let mut acp_ids: HashSet<String> = HashSet::new();

    if meta.is_file() {
        let file_name = root
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        match file_name {
            "state.vscdb" => {
                let workspace_cwd = root.parent().and_then(read_workspace_json_cwd);
                candidates.push(CursorStoreCandidate {
                    path: root.to_path_buf(),
                    kind: CursorStoreKind::StateDb,
                    workspace_hash: None,
                    sidecar_meta_path: None,
                    workspace_cwd,
                    session_id_hint: None,
                });
            }
            "store.db" => {
                let session_id = root
                    .parent()
                    .and_then(|dir| dir.file_name())
                    .and_then(|name| name.to_str())
                    .filter(|name| is_safe_cursor_session_id(name))
                    .map(str::to_string);
                let workspace_hash = root
                    .parent()
                    .and_then(|dir| dir.parent())
                    .and_then(|dir| dir.file_name())
                    .and_then(|name| name.to_str())
                    .map(str::to_string);
                let kind = if root
                    .parent()
                    .and_then(|dir| dir.parent())
                    .and_then(|dir| dir.file_name())
                    .map(|name| name == "acp-sessions")
                    .unwrap_or(false)
                {
                    CursorStoreKind::Acp
                } else {
                    CursorStoreKind::Legacy
                };
                if let Some(id) = session_id.as_ref()
                    && kind == CursorStoreKind::Acp
                {
                    acp_ids.insert(id.clone());
                }
                candidates.push(CursorStoreCandidate {
                    path: root.to_path_buf(),
                    kind,
                    workspace_hash: if kind == CursorStoreKind::Legacy {
                        workspace_hash
                    } else {
                        None
                    },
                    sidecar_meta_path: readable_sidecar(root),
                    workspace_cwd: None,
                    session_id_hint: session_id,
                });
            }
            _ => {
                return Err(ImportError::Runtime(format!(
                    "not a Cursor chat store or state database: {}",
                    root.display()
                )));
            }
        }
    } else {
        // Chat-store trees: <root>/{chats,acp-sessions} and <root>/.cursor/...
        let mut chat_bases: Vec<PathBuf> = vec![root.to_path_buf()];
        let nested_cursor = root.join(".cursor");
        if nested_cursor.is_dir() {
            chat_bases.push(nested_cursor);
        }
        let mut legacy_groups: BTreeMap<String, Vec<CursorStoreCandidate>> = BTreeMap::new();
        let mut acp_candidates: Vec<CursorStoreCandidate> = Vec::new();
        let root_name = root.file_name().and_then(|name| name.to_str());
        if root_name == Some("chats") {
            collect_legacy_chats(root, &mut legacy_groups, &mut warnings);
        } else if root_name == Some("acp-sessions") {
            collect_acp_stores(root, &mut acp_candidates, &mut acp_ids, &mut warnings);
        }
        for base in &chat_bases {
            let chats_root = base.join("chats");
            if chats_root.is_dir() && chats_root != root {
                collect_legacy_chats(&chats_root, &mut legacy_groups, &mut warnings);
            }
            let acp_root = base.join("acp-sessions");
            if acp_root.is_dir() && acp_root != root {
                collect_acp_stores(&acp_root, &mut acp_candidates, &mut acp_ids, &mut warnings);
            }
        }

        // Legacy candidates: an ACP store with the same uuid wins; multiple
        // workspace-hash drawers for one uuid are ambiguous -> skip (TS
        // `AmbiguousLegacyStoreError`).
        for (session_id, group) in legacy_groups {
            if acp_ids.contains(&session_id) {
                warnings.push(format!(
                    "cursor session {session_id}: ACP store preferred over {} legacy chats/ store(s)",
                    group.len()
                ));
                continue;
            }
            if group.len() > 1 {
                let drawers: Vec<String> = group
                    .iter()
                    .filter_map(|candidate| candidate.workspace_hash.clone())
                    .collect();
                warnings.push(format!(
                    "ambiguous legacy cursor store for session {session_id}: found in {} workspace-hash drawers ({}); skipped",
                    group.len(),
                    drawers.join(", ")
                ));
                continue;
            }
            if let Some(candidate) = group.into_iter().next() {
                candidates.push(candidate);
            }
        }
        candidates.extend(acp_candidates);

        // State DBs: <root>/User/... (Cursor user data root), <root>/...
        // (a `User` directory or its parent `Cursor` dir).
        let mut user_bases: Vec<PathBuf> = Vec::new();
        let mut user_candidate_bases = vec![root.to_path_buf(), root.join("User")];
        if let Some(name) = root.file_name().and_then(|name| name.to_str())
            && matches!(name, "globalStorage" | "workspaceStorage")
            && let Some(parent) = root.parent()
        {
            user_candidate_bases.push(parent.to_path_buf());
        }
        for base in user_candidate_bases {
            let has_global = base.join("globalStorage").is_dir();
            let has_workspace = base.join("workspaceStorage").is_dir();
            let has_direct_db = base.join("state.vscdb").is_file();
            if (has_global || has_workspace || has_direct_db) && !user_bases.contains(&base) {
                user_bases.push(base);
            }
        }
        for base in &user_bases {
            collect_state_dbs(base, &mut candidates, &mut warnings);
        }
    }

    if candidates.is_empty() {
        return Err(ImportError::Runtime(format!(
            "no Cursor chat stores found under {} (looked for chats/<workspaceHash>/<uuid>/store.db, acp-sessions/<uuid>/store.db, User/globalStorage/state.vscdb, User/workspaceStorage/*/state.vscdb)",
            root.display()
        )));
    }

    candidates.sort_by(|a, b| {
        a.path
            .cmp(&b.path)
            .then_with(|| a.kind.as_str().cmp(b.kind.as_str()))
    });
    let files = candidates.iter().map(|c| c.path.clone()).collect();
    Ok(CursorScanResult {
        files,
        candidates,
        warnings,
    })
}

fn readable_sidecar(store_db: &Path) -> Option<PathBuf> {
    let sidecar = store_db.parent()?.join("meta.json");
    if sidecar.is_file() {
        Some(sidecar)
    } else {
        None
    }
}

fn collect_legacy_chats(
    chats_root: &Path,
    legacy_groups: &mut BTreeMap<String, Vec<CursorStoreCandidate>>,
    warnings: &mut Vec<String>,
) {
    let Ok(read_dir) = std::fs::read_dir(chats_root) else {
        return;
    };
    for entry in read_dir.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let Some(workspace_hash) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Ok(sessions) = std::fs::read_dir(entry.path()) else {
            continue;
        };
        for session_entry in sessions.flatten() {
            if !session_entry.path().is_dir() {
                continue;
            }
            let Some(session_id) = session_entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if !is_safe_cursor_session_id(&session_id) {
                warnings.push(format!(
                    "skipped legacy cursor chat dir with unsafe session id `{session_id}`"
                ));
                continue;
            }
            let store_db = session_entry.path().join("store.db");
            if !store_db.is_file() {
                continue;
            }
            legacy_groups
                .entry(session_id.clone())
                .or_default()
                .push(CursorStoreCandidate {
                    sidecar_meta_path: readable_sidecar(&store_db),
                    path: store_db,
                    kind: CursorStoreKind::Legacy,
                    workspace_hash: Some(workspace_hash.clone()),
                    workspace_cwd: None,
                    session_id_hint: Some(session_id),
                });
        }
    }
}

fn collect_acp_stores(
    acp_root: &Path,
    out: &mut Vec<CursorStoreCandidate>,
    acp_ids: &mut HashSet<String>,
    warnings: &mut Vec<String>,
) {
    let Ok(read_dir) = std::fs::read_dir(acp_root) else {
        return;
    };
    for entry in read_dir.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let Some(session_id) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !is_safe_cursor_session_id(&session_id) {
            warnings.push(format!(
                "skipped cursor ACP session dir with unsafe session id `{session_id}`"
            ));
            continue;
        }
        let store_db = entry.path().join("store.db");
        if !store_db.is_file() {
            continue;
        }
        acp_ids.insert(session_id.clone());
        out.push(CursorStoreCandidate {
            sidecar_meta_path: readable_sidecar(&store_db),
            path: store_db,
            kind: CursorStoreKind::Acp,
            workspace_hash: None,
            workspace_cwd: None,
            session_id_hint: Some(session_id),
        });
    }
}

fn collect_state_dbs(
    user_base: &Path,
    out: &mut Vec<CursorStoreCandidate>,
    warnings: &mut Vec<String>,
) {
    let mut add = |path: PathBuf, workspace_cwd: Option<String>| {
        if path.is_file() {
            out.push(CursorStoreCandidate {
                path,
                kind: CursorStoreKind::StateDb,
                workspace_hash: None,
                sidecar_meta_path: None,
                workspace_cwd,
                session_id_hint: None,
            });
        }
    };

    let direct = user_base.join("state.vscdb");
    if direct.is_file() {
        let workspace_cwd = user_base
            .parent()
            .and_then(read_workspace_json_cwd)
            .or_else(|| read_workspace_json_cwd(user_base));
        add(direct, workspace_cwd);
    }
    let global = user_base.join("globalStorage").join("state.vscdb");
    if global.is_file() && global != user_base.join("state.vscdb") {
        add(global, None);
    }
    let workspace_storage = user_base.join("workspaceStorage");
    if workspace_storage.is_dir() {
        let Ok(read_dir) = std::fs::read_dir(&workspace_storage) else {
            return;
        };
        let mut dirs: Vec<PathBuf> = read_dir
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        dirs.sort();
        for dir in dirs {
            let db = dir.join("state.vscdb");
            if db.is_file() {
                let workspace_cwd = read_workspace_json_cwd(&dir);
                add(db, workspace_cwd);
            } else if let Ok(entries) = std::fs::read_dir(&dir) {
                // Some builds nest state.vscdb under a hash subdirectory.
                let _ = entries;
            }
        }
    }
    if !out
        .iter()
        .any(|candidate| candidate.kind == CursorStoreKind::StateDb)
    {
        let _ = warnings;
    }
}

/// Read `cwd` from a VS Code `workspace.json` (`{"folder":"file:///..."}` /
/// `{"workspace":"file:///..."}`).
fn read_workspace_json_cwd(workspace_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(workspace_dir.join("workspace.json")).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let folder = value
        .get("folder")
        .or_else(|| value.get("workspace"))
        .and_then(Value::as_str)?;
    uri_to_path(folder)
}

fn uri_to_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("file://") {
        let path_part = if let Some(after_host) = rest.strip_prefix("localhost") {
            after_host
        } else if rest.starts_with('/') {
            rest
        } else {
            // file://host/path — keep the path portion.
            match rest.find('/') {
                Some(idx) => &rest[idx..],
                None => rest,
            }
        };
        let decoded = percent_decode(path_part);
        return if decoded.is_empty() {
            None
        } else {
            Some(decoded)
        };
    }
    if trimmed.contains("://") {
        return None;
    }
    Some(trimmed.to_string())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Small crypto / encoding helpers (no extra dependencies)
// ---------------------------------------------------------------------------

fn short_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex::encode(&digest[..16])
}

/// Fit a native Cursor session id into the 64-char `sessions.id` column.
/// An oversized id is hashed to `cu_<32hex>` with a warning.
pub fn fit_cursor_session_id(raw_session_id: &str, label: &str) -> (String, Option<String>) {
    let raw = raw_session_id.trim();
    if raw.chars().count() > MAX_ID {
        let hashed = format!(
            "{CURSOR_SESSION_HASH_PREFIX}_{}",
            short_hash(raw.as_bytes())
        );
        let warning =
            format!("{label}: session id exceeded {MAX_ID} chars and was hashed to `{hashed}`");
        (hashed, Some(warning))
    } else {
        (raw.to_string(), None)
    }
}

/// Stable `messages.id` for one projected Cursor message: sha256 over
/// `(session_id, item_key)`.
fn make_message_id(session_id: &str, item_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"berry.cursor.message.v1");
    hasher.update([0x1f]);
    hasher.update(session_id.as_bytes());
    hasher.update([0x1f]);
    hasher.update(item_key.as_bytes());
    let digest = hasher.finalize();
    format!(
        "{CURSOR_MESSAGE_HASH_PREFIX}_{}",
        hex::encode(&digest[..16])
    )
}

/// Cursor legacy chats live under `~/.cursor/chats/<md5(workspacePath)>/...`.
/// Pure-Rust MD5 (no extra dependency) with the raw path bytes, never trimmed
/// (mirrors TS `workspaceHashFromPath`).
pub fn workspace_hash_from_path(workspace_path: &str) -> String {
    md5_hex(workspace_path.as_bytes())
}

fn md5_hex(input: &[u8]) -> String {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let mut data = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    data.push(0x80);
    while data.len() % 64 != 56 {
        data.push(0);
    }
    data.extend_from_slice(&bit_len.to_le_bytes());

    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;

    for chunk in data.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            m[i] = u32::from_le_bytes([word[0], word[1], word[2], word[3]]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            let sum = a.wrapping_add(f).wrapping_add(K[i]).wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(S[i]));
            a = temp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let digest = [
        a0.to_le_bytes(),
        b0.to_le_bytes(),
        c0.to_le_bytes(),
        d0.to_le_bytes(),
    ];
    let mut out = String::with_capacity(32);
    for part in digest {
        for byte in part {
            out.push_str(&format!("{byte:02x}"));
        }
    }
    out
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() || !cleaned.len().is_multiple_of(4) {
        return None;
    }
    let mut out = Vec::with_capacity(cleaned.len() / 4 * 3);
    for chunk in cleaned.chunks_exact(4) {
        let mut vals = [0u8; 4];
        let mut pad = 0usize;
        for (i, byte) in chunk.iter().enumerate() {
            vals[i] = match byte {
                b'A'..=b'Z' => byte - b'A',
                b'a'..=b'z' => byte - b'a' + 26,
                b'0'..=b'9' => byte - b'0' + 52,
                b'+' | b'-' => 62,
                b'/' | b'_' => 63,
                b'=' => {
                    pad += 1;
                    0
                }
                _ => return None,
            };
        }
        if pad > 2 {
            return None;
        }
        out.push((vals[0] << 2) | (vals[1] >> 4));
        if pad < 2 {
            out.push((vals[1] << 4) | (vals[2] >> 2));
        }
        if pad < 1 {
            out.push((vals[2] << 6) | vals[3]);
        }
    }
    Some(out)
}

// ---------------------------------------------------------------------------
// Timestamp normalisation (seconds / milliseconds / ISO-8601)
// ---------------------------------------------------------------------------

fn normalize_epoch_ms(value: f64) -> Option<i64> {
    if !value.is_finite() || value <= 0.0 {
        return None;
    }
    if value < 100_000_000_000.0 {
        Some((value * 1000.0).round() as i64)
    } else {
        Some(value.round() as i64)
    }
}

/// Parse a Cursor timestamp value: integer/float seconds or milliseconds,
/// numeric string, or ISO-8601 string. Values below `1e11` are seconds.
pub fn parse_cursor_timestamp(value: &Value) -> Option<i64> {
    match value {
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                normalize_epoch_ms(integer as f64)
            } else {
                number.as_f64().and_then(normalize_epoch_ms)
            }
        }
        Value::String(text) => parse_cursor_timestamp_str(text),
        _ => None,
    }
}

fn parse_cursor_timestamp_str(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(integer) = trimmed.parse::<i64>() {
        return normalize_epoch_ms(integer as f64);
    }
    if let Ok(float) = trimmed.parse::<f64>() {
        return normalize_epoch_ms(float);
    }
    parse_iso8601_ms(trimmed)
}

fn parse_iso8601_ms(raw: &str) -> Option<i64> {
    let text = raw.trim();
    let (date, rest) = text
        .split_once('T')
        .or_else(|| text.split_once('t'))
        .or_else(|| text.split_once(' '))?;
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: u32 = date_parts.next()?.parse().ok()?;
    let day: u32 = date_parts.next()?.parse().ok()?;
    if !(1900..=9999).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let rest = rest.trim_end_matches('Z').trim_end_matches('z');
    let (time_part, offset_secs) = match rest.find(['+', '-']) {
        Some(idx) => {
            let (time, offset) = rest.split_at(idx);
            let sign = if offset.starts_with('-') { -1 } else { 1 };
            let offset = &offset[1..];
            let (hours, minutes) = offset.split_once(':').unwrap_or((offset, "0"));
            let hours: i64 = hours.parse().ok()?;
            let minutes: i64 = minutes.parse().ok()?;
            (time, sign * (hours * 3600 + minutes * 60))
        }
        None => (rest, 0),
    };
    let mut time_parts = time_part.split(':');
    let hour: i64 = time_parts.next()?.parse().ok()?;
    let minute: i64 = time_parts.next()?.parse().ok()?;
    let seconds_part = time_parts.next()?;
    let (second_str, fraction) = seconds_part.split_once('.').unwrap_or((seconds_part, ""));
    let second: i64 = second_str.parse().ok()?;
    let millis: i64 = if fraction.is_empty() {
        0
    } else {
        let mut digits: String = fraction
            .chars()
            .filter(|c| c.is_ascii_digit())
            .take(3)
            .collect();
        while digits.len() < 3 {
            digits.push('0');
        }
        digits.parse().ok()?
    };
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs;
    Some(secs * 1000 + millis)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = ((month as i64) + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day as i64 - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

fn object_timestamp(object: &Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(value) = object.get(*key)
            && let Some(ts) = parse_cursor_timestamp(value)
        {
            return Some(ts);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Minimal generic protobuf reader (Cursor ConversationStateStructure blobs)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
enum ProtoValue<'a> {
    Varint(u64),
    Fixed64(u64),
    Fixed32,
    Bytes(&'a [u8]),
}

fn read_varint(data: &[u8], start: usize) -> Option<(u64, usize)> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
    let mut idx = start;
    loop {
        let byte = *data.get(idx)?;
        idx += 1;
        if shift < 64 {
            result |= ((byte & 0x7f) as u64) << shift;
        }
        if byte & 0x80 == 0 {
            return Some((result, idx - start));
        }
        shift += 7;
        if shift > 70 {
            return None;
        }
    }
}

fn parse_proto_fields(data: &[u8]) -> Option<Vec<(u32, ProtoValue<'_>)>> {
    let mut out = Vec::new();
    let mut idx = 0usize;
    while idx < data.len() {
        let (tag, used) = read_varint(data, idx)?;
        idx += used;
        let field = (tag >> 3) as u32;
        let wire = (tag & 0x07) as u8;
        if field == 0 {
            return None;
        }
        match wire {
            0 => {
                let (value, used) = read_varint(data, idx)?;
                idx += used;
                out.push((field, ProtoValue::Varint(value)));
            }
            1 => {
                let slice = data.get(idx..idx.checked_add(8)?)?;
                let value = u64::from_le_bytes(slice.try_into().ok()?);
                idx += 8;
                out.push((field, ProtoValue::Fixed64(value)));
            }
            2 => {
                let (len, used) = read_varint(data, idx)?;
                idx += used;
                let len = usize::try_from(len).ok()?;
                let end = idx.checked_add(len)?;
                let slice = data.get(idx..end)?;
                idx = end;
                out.push((field, ProtoValue::Bytes(slice)));
            }
            5 => {
                let _slice = data.get(idx..idx.checked_add(4)?)?;
                idx += 4;
                out.push((field, ProtoValue::Fixed32));
            }
            _ => return None,
        }
    }
    Some(out)
}

// ---------------------------------------------------------------------------
// Tool kinds + replay event builder
// ---------------------------------------------------------------------------

/// Map a Cursor tool name to the unified `ToolKind`.
///
/// K-04 mapping: `read_file` -> Read, `edit_file`/`reapply` -> Edit,
/// `run_terminal_cmd` -> Execute, `grep_search`/`codebase_search`/
/// `file_search` -> Search, `web_search`/`web_fetch` -> Fetch, else Other.
/// Cursor CLI model-facing spellings (`ReadFile`, `StrReplace`, `Shell`,
/// `Grep`, `ApplyPatch`, ...) are folded in as well.
pub fn map_tool_name(name: &str) -> ToolKind {
    let normalized = name.trim().to_ascii_lowercase();
    let canonical: String = normalized
        .chars()
        .map(|c| if matches!(c, ' ' | '-' | ':') { '_' } else { c })
        .collect();
    match canonical.as_str() {
        "read" | "read_file" | "readfile" | "view" | "view_file" | "open_file" => ToolKind::Read,
        "edit"
        | "edit_file"
        | "editfile"
        | "reapply"
        | "reapply_edit"
        | "write"
        | "write_file"
        | "writefile"
        | "create_file"
        | "strreplace"
        | "str_replace"
        | "str_replace_editor"
        | "strreplace_based_edit_tool"
        | "apply_patch"
        | "applypatch"
        | "patch"
        | "multiedit"
        | "search_replace"
        | "edit_notebook" => ToolKind::Edit,
        "delete" | "delete_file" | "deletefile" | "remove" | "rm" => ToolKind::Delete,
        "move" | "move_file" | "rename" => ToolKind::Move,
        "run_terminal_cmd" | "terminal" | "shell" | "bash" | "exec" | "execute" | "run_command"
        | "command" | "local_shell" | "await_shell" | "write_shell_stdin" => ToolKind::Execute,
        "grep_search" | "codebase_search" | "file_search" | "grep" | "glob" | "search" | "find"
        | "ls" | "list" | "list_dir" | "ripgrep" | "rg" | "tool_search" | "toolsearch" => {
            ToolKind::Search
        }
        "web_search" | "websearch" | "web_fetch" | "webfetch" | "fetch" | "http" => ToolKind::Fetch,
        "task" | "agent" | "subagent" => ToolKind::Subagent,
        "switch_mode" | "switchmode" => ToolKind::SwitchMode,
        _ => ToolKind::Other,
    }
}

#[derive(Debug, Clone)]
struct ToolMeta {
    name: Option<String>,
    kind: ToolKind,
}

struct CursorBuilder {
    session_id: String,
    stats: CursorSessionStats,
    warnings: Vec<String>,
    messages: Vec<CursorProjectedMessage>,
    events: Vec<BerryEvent>,
    pending_tools: HashMap<String, ToolMeta>,
    seen_message_ids: HashSet<String>,
    seen_local_ids: HashSet<String>,
    seen_event_ids: HashSet<String>,
    created_at: i64,
    updated_at: i64,
    fallback_ts: i64,
    first_user_text: Option<String>,
}

impl CursorBuilder {
    fn new(session_id: String, seed_created_at: i64, seed_updated_at: i64) -> Self {
        Self {
            session_id,
            stats: CursorSessionStats::default(),
            warnings: Vec::new(),
            messages: Vec::new(),
            events: Vec::new(),
            pending_tools: HashMap::new(),
            seen_message_ids: HashSet::new(),
            seen_local_ids: HashSet::new(),
            seen_event_ids: HashSet::new(),
            created_at: seed_created_at.max(0),
            updated_at: seed_updated_at.max(0),
            fallback_ts: seed_created_at.max(0),
            first_user_text: None,
        }
    }

    fn set_fallback_ts(&mut self, ts: i64) {
        if ts > 0 {
            self.fallback_ts = ts;
        }
    }

    fn note_ts(&mut self, ts: i64) {
        if ts > 0 {
            if self.created_at == 0 || ts < self.created_at {
                self.created_at = ts;
            }
            if ts > self.updated_at {
                self.updated_at = ts;
            }
        }
    }

    fn note_first_user_text(&mut self, text: &str) {
        if self.first_user_text.is_none() {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                self.first_user_text = Some(trimmed.to_string());
            }
        }
    }

    fn project_message(&mut self, role: &str, text: &str, created_at: i64, item_key: &str) -> bool {
        let id = make_message_id(&self.session_id, item_key);
        if !self.seen_message_ids.insert(id.clone()) {
            return false;
        }
        let lid = format!("cursor:{}:{}", self.session_id, item_key);
        let local_id =
            if lid.chars().count() <= MAX_LOCAL_ID && self.seen_local_ids.insert(lid.clone()) {
                Some(lid)
            } else {
                None
            };
        let seq = self.messages.len() as i64 + 1;
        self.messages.push(CursorProjectedMessage {
            id,
            role: role.to_string(),
            seq,
            local_id,
            content: json!({"type": "text", "text": text}),
            created_at,
        });
        match role {
            "user" => self.stats.user_messages += 1,
            "assistant" => self.stats.assistant_messages += 1,
            _ => {}
        }
        true
    }

    fn push_event(
        &mut self,
        native_item_id: &str,
        timestamp: i64,
        channel: Channel,
        payload: BerryEventPayload,
        correlation_id: Option<String>,
    ) {
        let event_type = payload.type_name();
        let event_id = derive_event_id(&EventIdInput {
            session_id: &self.session_id,
            agent: None,
            native_session_id: None,
            native_turn_id: None,
            native_item_id: Some(native_item_id),
            event_type,
            revision: None,
        });
        if !self.seen_event_ids.insert(event_id.clone()) {
            self.stats.duplicate_events += 1;
            return;
        }
        self.events.push(BerryEvent {
            schema_version: BERRY_EVENT_SCHEMA_VERSION,
            event_id,
            session_id: self.session_id.clone(),
            turn_id: None,
            epoch: None,
            seq: None,
            timestamp,
            source_seq: None,
            ingested_at: None,
            source: EventSource {
                kind: SourceKind::Agent,
                agent: Some(CURSOR_AGENT.to_string()),
                backend: Some(CURSOR_BACKEND.to_string()),
                native_item_id: Some(native_item_id.to_string()),
                ..Default::default()
            },
            parent_event_id: None,
            correlation_id,
            channel,
            origin: Some(Origin::Replay),
            payload,
        });
    }

    fn emit_message_settled(&mut self, item_key: &str, timestamp: i64, text: &str) {
        let payload = BerryEventPayload::MessageSettled {
            stream: StreamRef::text(format!("legacy-cursor-{item_key}")),
            item_id: Some(item_key.to_string()),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        };
        self.push_event(item_key, timestamp, Channel::Transcript, payload, None);
    }

    fn emit_thinking(&mut self, item_key: &str, timestamp: i64, text: &str) {
        self.stats.thinking_events += 1;
        let payload = BerryEventPayload::ThinkingSettled {
            stream: StreamRef::reasoning(format!("legacy-cursor-{item_key}-thinking")),
            item_id: Some(item_key.to_string()),
            final_text: text.to_string(),
            supersedes_stream_id: None,
        };
        self.push_event(item_key, timestamp, Channel::Transcript, payload, None);
    }

    fn emit_tool_start(
        &mut self,
        call_id: &str,
        name: Option<String>,
        input: Value,
        timestamp: i64,
    ) {
        let kind = name
            .as_deref()
            .map(map_tool_name)
            .unwrap_or(ToolKind::Other);
        self.pending_tools.insert(
            call_id.to_string(),
            ToolMeta {
                name: name.clone(),
                kind,
            },
        );
        self.stats.tool_starts += 1;
        let record = ToolCallRecord {
            call_id: call_id.to_string(),
            native_call_id: Some(call_id.to_string()),
            name: name.clone(),
            native_name: name,
            title: None,
            kind,
            status: ToolStatus::InProgress,
            input: Some(input),
            output: None,
            error: None,
            ..Default::default()
        };
        self.push_event(
            call_id,
            timestamp,
            Channel::Transcript,
            BerryEventPayload::ToolStarted { tool: record },
            Some(call_id.to_string()),
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn emit_tool_finish(
        &mut self,
        call_id: &str,
        fallback_name: Option<String>,
        timestamp: i64,
        failed: bool,
        output: Option<Value>,
        error: Option<String>,
    ) {
        let meta = self.pending_tools.remove(call_id);
        if meta.is_none() {
            self.stats.unpaired_tool_results += 1;
        }
        let name = meta.as_ref().and_then(|m| m.name.clone()).or(fallback_name);
        let kind = meta.as_ref().map(|m| m.kind).unwrap_or_else(|| {
            name.as_deref()
                .map(map_tool_name)
                .unwrap_or(ToolKind::Other)
        });
        let (status, error_text) = if failed {
            self.stats.tool_failures += 1;
            (
                ToolStatus::Failed,
                Some(error.unwrap_or_else(|| {
                    output
                        .as_ref()
                        .map(output_preview)
                        .unwrap_or_else(|| "tool failed".to_string())
                })),
            )
        } else {
            self.stats.tool_completions += 1;
            (ToolStatus::Completed, None)
        };
        let record = ToolCallRecord {
            call_id: call_id.to_string(),
            native_call_id: Some(call_id.to_string()),
            name: name.clone(),
            native_name: name,
            title: None,
            kind,
            status,
            input: None,
            output,
            error: error_text,
            ..Default::default()
        };
        let payload = if failed {
            BerryEventPayload::ToolFailed { tool: record }
        } else {
            BerryEventPayload::ToolCompleted { tool: record }
        };
        self.push_event(
            call_id,
            timestamp,
            Channel::Transcript,
            payload,
            Some(call_id.to_string()),
        );
    }

    fn finalize_warnings(&mut self) {
        let s = &self.stats;
        if s.bad_blobs > 0 {
            self.warnings.push(format!(
                "{} blob(s) were missing or failed to decode; skipped",
                s.bad_blobs
            ));
        }
        if s.ignored_prompt_messages > 0 {
            self.warnings.push(format!(
                "ignored {} prompt message(s) with an unsupported role",
                s.ignored_prompt_messages
            ));
        }
        if s.context_items > 0 {
            self.warnings.push(format!(
                "skipped {} user context item(s) (harness blocks, not user turns)",
                s.context_items
            ));
        }
        if s.malformed_bubbles > 0 {
            self.warnings.push(format!(
                "skipped {} malformed bubble(s) / cursorDiskKV row(s)",
                s.malformed_bubbles
            ));
        }
        if s.ignored_bubbles > 0 {
            self.warnings.push(format!(
                "ignored {} bubble(s) with an unsupported or missing type",
                s.ignored_bubbles
            ));
        }
        if s.code_blocks_ignored > 0 {
            self.warnings.push(format!(
                "ignored code blocks on {} bubble(s)",
                s.code_blocks_ignored
            ));
        }
        if s.error_bubbles > 0 {
            self.warnings
                .push(format!("ignored {} error bubble(s)", s.error_bubbles));
        }
        if s.missing_tool_ids > 0 {
            self.warnings.push(format!(
                "{} tool call(s) carried no native id; synthetic ids used",
                s.missing_tool_ids
            ));
        }
        if s.unpaired_tool_results > 0 {
            self.warnings.push(format!(
                "{} tool result(s) named no pending tool call",
                s.unpaired_tool_results
            ));
        }
        if s.duplicate_events > 0 {
            self.warnings.push(format!(
                "deduplicated {} duplicate event(s) within the session",
                s.duplicate_events
            ));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn finish(
        mut self,
        path: PathBuf,
        kind: CursorStoreKind,
        raw_session_id: String,
        cwd: Option<String>,
        explicit_title: Option<String>,
        model: Option<String>,
        metadata: Value,
        file_mtime: i64,
        extra_warnings: Vec<String>,
    ) -> CursorTranscript {
        self.finalize_warnings();
        let mut warnings = extra_warnings;
        warnings.extend(self.warnings);
        let title = explicit_title
            .map(|title| title.trim().to_string())
            .filter(|title| !title.is_empty() && title != CURSOR_DEFAULT_COMPOSER_NAME)
            .or_else(|| {
                self.first_user_text
                    .as_ref()
                    .map(|text| crate::import::truncate_chars(text.trim(), MAX_TITLE_TEXT_CHARS))
                    .map(|text| text.trim().to_string())
                    .filter(|title| !title.is_empty())
            });
        let created_at = if self.created_at > 0 {
            self.created_at
        } else {
            self.fallback_ts.max(file_mtime)
        };
        let updated_at = if self.updated_at > 0 {
            self.updated_at.max(created_at)
        } else {
            created_at
        };
        CursorTranscript {
            path,
            kind,
            raw_session_id,
            session_id: self.session_id,
            cwd,
            title,
            model,
            metadata,
            messages: self.messages,
            events: self.events,
            created_at,
            updated_at,
            warnings,
            stats: self.stats,
        }
    }
}

fn build_cursor_metadata(
    kind: CursorStoreKind,
    path: &Path,
    raw_session_id: &str,
    workspace_hash: Option<&str>,
) -> Value {
    let mut metadata = Map::new();
    metadata.insert("flavor".to_string(), json!("cursor"));
    metadata.insert("source".to_string(), json!(CURSOR_BACKEND));
    metadata.insert("store".to_string(), json!(kind.as_str()));
    metadata.insert("file".to_string(), json!(path.display().to_string()));
    metadata.insert("cursorSessionId".to_string(), json!(raw_session_id));
    if let Some(hash) = workspace_hash {
        metadata.insert("workspaceHash".to_string(), json!(hash));
    }
    Value::Object(metadata)
}

fn parse_maybe_json_value(value: &Value) -> Value {
    match value {
        Value::String(text) => {
            let trimmed = text.trim();
            if (trimmed.starts_with('{') || trimmed.starts_with('['))
                && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
            {
                return parsed;
            }
            value.clone()
        }
        other => other.clone(),
    }
}

fn parse_tool_former_value(value: &Value) -> Option<Value> {
    match value {
        Value::Object(_) | Value::Array(_) => Some(value.clone()),
        Value::String(text) => {
            let trimmed = text.trim();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                serde_json::from_str::<Value>(trimmed).ok()
            } else {
                None
            }
        }
        _ => None,
    }
}

fn classify_tool_outcome(outcome: Option<&Value>) -> Option<(bool, Option<String>)> {
    let outcome = outcome?;
    if let Value::String(text) = outcome {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return None;
        }
        if (trimmed.starts_with('{') || trimmed.starts_with('['))
            && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
        {
            return classify_tool_outcome(Some(&parsed));
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.contains("error")
            || lower.contains("fail")
            || lower.contains("reject")
            || lower.contains("denied")
        {
            return Some((true, Some(trimmed.to_string())));
        }
        return Some((false, None));
    }
    let object = outcome.as_object()?;
    if truthy(object.get("aborted")) {
        return Some((true, Some("aborted".to_string())));
    }
    const ERROR_KEYS: [&str; 14] = [
        "failure",
        "rejected",
        "permissionDenied",
        "timeout",
        "spawnError",
        "error",
        "fileNotFound",
        "notFile",
        "invalidFile",
        "fileBusy",
        "readPermissionDenied",
        "writePermissionDenied",
        "toolNotFound",
        "serverNotFound",
    ];
    for key in ERROR_KEYS {
        if let Some(inner) = object.get(key)
            && !inner.is_null()
        {
            let detail = outcome_error_text(inner).unwrap_or_else(|| key.to_string());
            return Some((true, Some(detail)));
        }
    }
    if let Some(success) = object.get("success") {
        if let Some(mcp) = success.get("mcp")
            && truthy(mcp.get("isError"))
        {
            let detail =
                outcome_error_text(success).unwrap_or_else(|| "mcp tool error".to_string());
            return Some((true, Some(detail)));
        }
        if truthy(success.get("isError")) {
            let detail = outcome_error_text(success).unwrap_or_else(|| "tool error".to_string());
            return Some((true, Some(detail)));
        }
        return Some((false, None));
    }
    None
}

fn outcome_error_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => non_empty(text),
        Value::Object(object) => {
            for key in [
                "reason",
                "error",
                "message",
                "errorMessage",
                "detail",
                "denialKind",
                "denial_kind",
            ] {
                if let Some(found) = object.get(key)
                    && let Some(text) = outcome_error_text(found)
                {
                    return Some(text);
                }
            }
            None
        }
        other => non_empty(&other.to_string()),
    }
}

fn cursor_outcome_from_part(part: &Map<String, Value>) -> Option<Value> {
    let provider = part.get("providerOptions").and_then(Value::as_object);
    if let Some(cursor) = provider
        .and_then(|p| p.get("cursor"))
        .and_then(Value::as_object)
        && let Some(high) = cursor.get("highLevelToolCallResult")
    {
        if let Some(output) = high.get("output") {
            return Some(output.clone());
        }
        return Some(high.clone());
    }
    for key in [
        "highLevelToolCallResult",
        "cursorToolOutcome",
        "toolOutcome",
    ] {
        if let Some(value) = part.get(key) {
            if let Some(output) = value.get("output") {
                return Some(output.clone());
            }
            return Some(value.clone());
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Legacy chat store (`~/.cursor/chats/.../store.db`, `acp-sessions/...`)
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct LegacyMeta {
    name: Option<String>,
    last_used_model: Option<String>,
    latest_root_blob_id: Option<String>,
    created_at: Option<i64>,
}

#[derive(Debug, Default)]
struct SidecarMeta {
    cwd: Option<String>,
    title: Option<String>,
    model: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
}

fn string_field(object: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = object.get(*key).and_then(Value::as_str).and_then(non_empty) {
            return Some(text.trim().to_string());
        }
    }
    None
}

fn number_field(object: &Map<String, Value>, keys: &[&str]) -> Option<i64> {
    for key in keys {
        if let Some(value) = object.get(*key)
            && let Some(ts) = parse_cursor_timestamp(value)
        {
            return Some(ts);
        }
    }
    None
}

/// Decode a Cursor chat-store `meta` value: raw JSON text or hex-encoded
/// UTF-8 JSON (mirrors TS `decodeMetaValue`).
pub fn decode_meta_value(value: &str) -> Option<Map<String, Value>> {
    let trimmed = value.trim();
    if trimmed.starts_with('{')
        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed)
    {
        return Some(map);
    }
    if !trimmed.is_empty()
        && trimmed.len().is_multiple_of(2)
        && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
        && let Ok(bytes) = hex::decode(trimmed)
        && let Ok(text) = String::from_utf8(bytes)
    {
        let text = text.trim();
        if text.starts_with('{')
            && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text)
        {
            return Some(map);
        }
    }
    None
}

fn read_sidecar_meta(path: Option<&Path>) -> Option<SidecarMeta> {
    let path = path?;
    let raw = std::fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let object = value.as_object()?;
    Some(SidecarMeta {
        cwd: string_field(object, &["cwd", "workspacePath", "path"])
            .and_then(|text| uri_to_path(&text)),
        title: string_field(object, &["title", "name"]),
        model: string_field(object, &["model", "lastUsedModel", "modelName"]),
        created_at: number_field(object, &["createdAtMs", "createdAt", "created_at_ms"]),
        updated_at: number_field(object, &["updatedAtMs", "updatedAt", "updated_at_ms"]),
    })
}

fn parse_legacy_meta(map: &Map<String, Value>) -> LegacyMeta {
    LegacyMeta {
        name: string_field(map, &["name", "title"]),
        last_used_model: string_field(map, &["lastUsedModel", "model"]),
        latest_root_blob_id: string_field(map, &["latestRootBlobId"]),
        created_at: number_field(map, &["createdAt", "createdAtMs", "updatedAt"]),
    }
}

fn open_sqlite_read_only(path: &Path, busy_ms: u64) -> Option<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(path, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(busy_ms));
    Some(conn)
}

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [table],
        |_| Ok(()),
    )
    .is_ok()
}

fn row_value_to_string(row: &rusqlite::Row<'_>, idx: usize) -> Option<String> {
    match row.get_ref(idx).ok()? {
        rusqlite::types::ValueRef::Text(bytes) | rusqlite::types::ValueRef::Blob(bytes) => {
            Some(String::from_utf8_lossy(bytes).into_owned())
        }
        rusqlite::types::ValueRef::Integer(value) => Some(value.to_string()),
        rusqlite::types::ValueRef::Real(value) => Some(value.to_string()),
        rusqlite::types::ValueRef::Null => None,
    }
}

fn row_value_to_bytes(row: &rusqlite::Row<'_>, idx: usize) -> Option<Vec<u8>> {
    match row.get_ref(idx).ok()? {
        rusqlite::types::ValueRef::Text(bytes) | rusqlite::types::ValueRef::Blob(bytes) => {
            Some(bytes.to_vec())
        }
        rusqlite::types::ValueRef::Integer(value) => Some(value.to_string().into_bytes()),
        rusqlite::types::ValueRef::Real(value) => Some(value.to_string().into_bytes()),
        rusqlite::types::ValueRef::Null => None,
    }
}

fn lookup_blob<'a>(blobs: &'a HashMap<String, Vec<u8>>, id: &str) -> Option<&'a [u8]> {
    if let Some(data) = blobs.get(id) {
        return Some(data.as_slice());
    }
    let lower = id.to_ascii_lowercase();
    if let Some(data) = blobs.get(&lower) {
        return Some(data.as_slice());
    }
    blobs
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(&lower))
        .map(|(_, data)| data.as_slice())
}

struct RawChatStore {
    meta: Option<LegacyMeta>,
    meta_decoded: bool,
    meta_present: bool,
    blobs: HashMap<String, Vec<u8>>,
}

fn read_chat_store(path: &Path) -> Result<RawChatStore, String> {
    let conn = open_sqlite_read_only(path, 2_000).ok_or_else(|| {
        format!(
            "cannot open cursor chat store {} read-only (busy or unreadable)",
            path.display()
        )
    })?;
    if !table_exists(&conn, "blobs") {
        return Err(format!(
            "cursor chat store {} has no blobs table",
            path.display()
        ));
    }

    let mut meta_present = false;
    let mut meta_decoded = false;
    let mut meta: Option<LegacyMeta> = None;
    if table_exists(&conn, "meta")
        && let Ok(mut stmt) = conn.prepare("SELECT value FROM meta LIMIT 1")
        && let Ok(mut rows) = stmt.query([])
        && let Ok(Some(row)) = rows.next()
        && let Some(raw) = row_value_to_string(row, 0)
    {
        meta_present = true;
        if let Some(map) = decode_meta_value(&raw) {
            meta_decoded = true;
            meta = Some(parse_legacy_meta(&map));
        }
    }

    let mut blobs: HashMap<String, Vec<u8>> = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT id, data FROM blobs")
        .map_err(|err| format!("cursor chat store {}: {err}", path.display()))?;
    let mut rows = stmt
        .query([])
        .map_err(|err| format!("cursor chat store {}: {err}", path.display()))?;
    while let Ok(Some(row)) = rows.next() {
        let Some(id) = row_value_to_string(row, 0) else {
            continue;
        };
        let id = id.trim().to_string();
        if id.is_empty() {
            continue;
        }
        match row_value_to_bytes(row, 1) {
            Some(data) => {
                blobs.insert(id, data);
            }
            None => {
                blobs.insert(id, Vec::new());
            }
        }
    }

    Ok(RawChatStore {
        meta,
        meta_decoded,
        meta_present,
        blobs,
    })
}

#[derive(Debug, Default)]
struct LegacyRootDecode {
    prompt_blob_ids: Vec<String>,
    inline_messages: Vec<Value>,
    workspace_uris: Vec<String>,
    start_time_ms: Option<i64>,
    user_times: VecDeque<i64>,
    assistant_times: VecDeque<i64>,
    tool_times: HashMap<String, (Option<i64>, Option<i64>)>,
    decoded: bool,
}

fn proto_ts(value: ProtoValue<'_>) -> Option<i64> {
    match value {
        ProtoValue::Varint(v) => normalize_epoch_ms(v as f64),
        ProtoValue::Fixed64(v) => normalize_epoch_ms(v as f64),
        _ => None,
    }
}

fn collect_turn_blob(
    bytes: &[u8],
    blobs: &HashMap<String, Vec<u8>>,
    decode: &mut LegacyRootDecode,
    visited: &mut HashSet<String>,
    stats: &mut CursorSessionStats,
    depth: usize,
) {
    if depth > 4 || bytes.is_empty() {
        return;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        let id = text.trim();
        if !id.is_empty()
            && lookup_blob(blobs, id).is_some()
            && visited.insert(id.to_ascii_lowercase())
            && let Some(blob) = lookup_blob(blobs, id)
        {
            stats.blobs_read += 1;
            collect_turn_blob(blob, blobs, decode, visited, stats, depth + 1);
            return;
        }
    }
    let Some(fields) = parse_proto_fields(bytes) else {
        return;
    };
    let mut tool_call_id: Option<String> = None;
    let mut started_at: Option<i64> = None;
    let mut completed_at: Option<i64> = None;
    let mut assistant_start: Option<i64> = None;
    let mut user_start: Option<i64> = None;
    let mut nested: Vec<Vec<u8>> = Vec::new();
    for (field, value) in fields {
        match (field, value) {
            (2, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                assistant_start = proto_ts(value).or(assistant_start);
            }
            (25, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                user_start = proto_ts(value).or(user_start);
            }
            (57, ProtoValue::Bytes(bytes)) => {
                if let Ok(text) = std::str::from_utf8(bytes) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        tool_call_id = Some(trimmed.to_string());
                    }
                }
            }
            (59, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                started_at = proto_ts(value).or(started_at);
            }
            (60, ProtoValue::Varint(_) | ProtoValue::Fixed64(_)) => {
                completed_at = proto_ts(value).or(completed_at);
            }
            (_, ProtoValue::Bytes(child)) => {
                nested.push(child.to_vec());
            }
            _ => {}
        }
    }
    if let Some(call_id) = tool_call_id {
        let entry = decode.tool_times.entry(call_id).or_insert((None, None));
        if entry.0.is_none() {
            entry.0 = started_at;
        }
        if entry.1.is_none() {
            entry.1 = completed_at;
        }
    } else if let Some(ts) = assistant_start {
        decode.assistant_times.push_back(ts);
    } else if let Some(ts) = user_start {
        decode.user_times.push_back(ts);
    }
    for child in nested {
        collect_turn_blob(&child, blobs, decode, visited, stats, depth + 1);
    }
}

fn decode_legacy_root(
    root_id: Option<&str>,
    blobs: &HashMap<String, Vec<u8>>,
    stats: &mut CursorSessionStats,
) -> LegacyRootDecode {
    let Some(root_id) = root_id else {
        return LegacyRootDecode::default();
    };
    let Some(root_bytes) = lookup_blob(blobs, root_id) else {
        stats.bad_blobs += 1;
        return LegacyRootDecode::default();
    };
    stats.blobs_read += 1;
    decode_root_proto_bytes(root_bytes, blobs, stats)
}

fn decode_root_proto_bytes(
    root_bytes: &[u8],
    blobs: &HashMap<String, Vec<u8>>,
    stats: &mut CursorSessionStats,
) -> LegacyRootDecode {
    let mut decode = LegacyRootDecode::default();
    let Some(fields) = parse_proto_fields(root_bytes) else {
        stats.bad_blobs += 1;
        return decode;
    };
    decode.decoded = true;
    let mut visited: HashSet<String> = HashSet::new();
    for (field, value) in fields {
        match (field, value) {
            (1, ProtoValue::Bytes(bytes)) => {
                if let Ok(text) = std::str::from_utf8(bytes) {
                    let id = text.trim();
                    if !id.is_empty() {
                        if id.starts_with('{')
                            && let Ok(parsed) = serde_json::from_str::<Value>(id)
                            && parsed.is_object()
                        {
                            decode.inline_messages.push(parsed);
                            continue;
                        }
                        decode.prompt_blob_ids.push(id.to_string());
                    }
                }
            }
            (8, ProtoValue::Bytes(bytes)) => {
                collect_turn_blob(bytes, blobs, &mut decode, &mut visited, stats, 0);
            }
            (9, ProtoValue::Bytes(bytes)) => {
                if let Ok(text) = std::str::from_utf8(bytes) {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        decode.workspace_uris.push(trimmed.to_string());
                    }
                }
            }
            (26, value) => {
                if let Some(ts) = proto_ts(value) {
                    decode.start_time_ms = Some(ts);
                }
            }
            _ => {}
        }
    }
    decode
}

fn extract_user_query_tag(text: &str) -> Option<String> {
    let start_tag = "<user_query>";
    let end_tag = "</user_query>";
    let start = text.find(start_tag)?;
    let after = &text[start + start_tag.len()..];
    let end = after.find(end_tag).unwrap_or(after.len());
    non_empty(after[..end].trim())
}

fn looks_like_context_block(text: &str) -> bool {
    let trimmed = text.trim_start();
    if !trimmed.starts_with('<') {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    const CONTEXT_PREFIXES: [&str; 12] = [
        "<user_info",
        "<rules",
        "<agent_transcripts",
        "<environment_details",
        "<open_files",
        "<project_layout",
        "<system_reminder",
        "<custom_instructions",
        "<attached_files",
        "<context",
        "<file_content",
        "<terminal_state",
    ];
    CONTEXT_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
}

fn classify_legacy_user_text(
    text: &str,
    queries: &mut Vec<String>,
    texts: &mut Vec<String>,
    context_items: &mut u64,
) {
    if let Some(query) = extract_user_query_tag(text) {
        queries.push(query);
    } else if looks_like_context_block(text) {
        *context_items += 1;
    } else if let Some(text) = non_empty(text) {
        texts.push(text);
    }
}

fn extract_legacy_user_text(content: &Value, stats: &mut CursorSessionStats) -> Option<String> {
    let mut queries: Vec<String> = Vec::new();
    let mut texts: Vec<String> = Vec::new();
    let mut context_items = 0u64;

    match content {
        Value::String(text) => {
            classify_legacy_user_text(text, &mut queries, &mut texts, &mut context_items);
        }
        Value::Array(items) => {
            for item in items {
                match item {
                    Value::String(text) => {
                        classify_legacy_user_text(
                            text,
                            &mut queries,
                            &mut texts,
                            &mut context_items,
                        );
                    }
                    Value::Object(object) => {
                        let part_type = object
                            .get("type")
                            .and_then(Value::as_str)
                            .map(|ty| ty.trim().to_ascii_lowercase())
                            .unwrap_or_default();
                        if matches!(
                            part_type.as_str(),
                            "" | "text" | "input_text" | "user_query" | "query"
                        ) {
                            if let Some(text) = object
                                .get("text")
                                .or_else(|| object.get("query"))
                                .and_then(Value::as_str)
                            {
                                classify_legacy_user_text(
                                    text,
                                    &mut queries,
                                    &mut texts,
                                    &mut context_items,
                                );
                            }
                        } else {
                            context_items += 1;
                        }
                    }
                    _ => {}
                }
            }
        }
        Value::Object(object) => {
            if let Some(text) = object
                .get("text")
                .or_else(|| object.get("query"))
                .and_then(Value::as_str)
            {
                classify_legacy_user_text(text, &mut queries, &mut texts, &mut context_items);
            }
        }
        _ => {}
    }
    stats.context_items += context_items;
    if !queries.is_empty() {
        join_parts(queries)
    } else {
        join_parts(texts)
    }
}

#[derive(Debug, Clone)]
struct ParsedToolCall {
    call_id: String,
    call_id_missing: bool,
    name: Option<String>,
    args: Value,
}

fn parse_tool_call_object(object: &Map<String, Value>, fallback_id: String) -> ParsedToolCall {
    let nested = object.get("toolCall").and_then(Value::as_object);
    let function = object.get("function").and_then(Value::as_object);
    let explicit_id = [
        "toolCallId",
        "tool_call_id",
        "toolCallID",
        "callId",
        "call_id",
        "id",
    ]
    .iter()
    .find_map(|key| object.get(*key).and_then(Value::as_str).and_then(non_empty))
    .or_else(|| {
        nested.and_then(|inner| {
            ["id", "toolCallId", "callId"]
                .iter()
                .find_map(|key| inner.get(*key).and_then(Value::as_str).and_then(non_empty))
        })
    });
    let call_id_missing = explicit_id.is_none();
    let call_id = explicit_id.unwrap_or(fallback_id);
    let name = string_field(object, &["toolName", "tool_name", "name"])
        .or_else(|| nested.and_then(|inner| string_field(inner, &["name", "toolName"])))
        .or_else(|| function.and_then(|inner| string_field(inner, &["name"])));
    let raw_args = ["args", "input", "arguments", "params", "rawArgs"]
        .iter()
        .find_map(|key| object.get(*key).filter(|value| !value.is_null()))
        .or_else(|| {
            nested.and_then(|inner| {
                ["args", "input", "arguments", "params"]
                    .iter()
                    .find_map(|key| inner.get(*key).filter(|value| !value.is_null()))
            })
        })
        .or_else(|| function.and_then(|inner| inner.get("arguments")));
    let args = raw_args
        .map(parse_maybe_json_value)
        .unwrap_or_else(|| json!({}));
    ParsedToolCall {
        call_id,
        call_id_missing,
        name,
        args,
    }
}

fn handle_assistant_object(
    object: &Map<String, Value>,
    index: usize,
    item_key: &str,
    texts: &mut Vec<String>,
    thinking: &mut Vec<String>,
    tools: &mut Vec<ParsedToolCall>,
) {
    let part_type = object
        .get("type")
        .and_then(Value::as_str)
        .map(|ty| ty.trim().to_ascii_lowercase().replace(['-', ' '], "_"))
        .unwrap_or_default();
    if part_type.contains("reason") || part_type.contains("think") {
        if let Some(text) = object
            .get("thinking")
            .or_else(|| object.get("text"))
            .and_then(Value::as_str)
            .and_then(non_empty)
        {
            thinking.push(text);
        }
        return;
    }
    let is_tool_part = part_type.contains("tool")
        || object.contains_key("toolCallId")
        || object.contains_key("tool_call_id")
        || object.contains_key("toolName")
        || object.contains_key("tool_name");
    if is_tool_part {
        let fallback = format!("cursor-tool-{item_key}-{}", index + 1);
        tools.push(parse_tool_call_object(object, fallback));
        return;
    }
    if let Some(text) = object
        .get("text")
        .and_then(Value::as_str)
        .and_then(non_empty)
    {
        texts.push(text);
    } else if let Some(text) = object
        .get("content")
        .and_then(Value::as_str)
        .and_then(non_empty)
    {
        texts.push(text);
    }
}

/// Extract assistant content parts into `(texts, thinking, tool_calls)`.
fn extract_assistant_parts(
    content: &Value,
    item_key: &str,
) -> (Vec<String>, Vec<String>, Vec<ParsedToolCall>) {
    let mut texts: Vec<String> = Vec::new();
    let mut thinking: Vec<String> = Vec::new();
    let mut tools: Vec<ParsedToolCall> = Vec::new();
    match content {
        Value::String(text) => {
            if let Some(text) = non_empty(text) {
                texts.push(text);
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                match item {
                    Value::String(text) => {
                        if let Some(text) = non_empty(text) {
                            texts.push(text);
                        }
                    }
                    Value::Object(object) => {
                        handle_assistant_object(
                            object,
                            index,
                            item_key,
                            &mut texts,
                            &mut thinking,
                            &mut tools,
                        );
                    }
                    _ => {}
                }
            }
        }
        Value::Object(object) => {
            handle_assistant_object(object, 0, item_key, &mut texts, &mut thinking, &mut tools);
        }
        _ => {}
    }
    (texts, thinking, tools)
}

impl CursorBuilder {
    fn process_legacy_prompt_json(
        &mut self,
        blob_id: &str,
        value: &Value,
        decode: &mut LegacyRootDecode,
    ) {
        let Some(object) = value.as_object() else {
            self.stats.bad_blobs += 1;
            return;
        };
        self.stats.prompt_messages += 1;
        let role = object
            .get("role")
            .and_then(Value::as_str)
            .map(|role| role.trim().to_ascii_lowercase())
            .unwrap_or_default();
        let item_key = object
            .get("id")
            .and_then(Value::as_str)
            .and_then(non_empty)
            .unwrap_or_else(|| blob_id.to_string());
        match role.as_str() {
            "system" => {
                self.stats.ignored_prompt_messages += 1;
            }
            "user" => {
                let content = object.get("content").unwrap_or(&Value::Null);
                if let Some(text) = extract_legacy_user_text(content, &mut self.stats) {
                    let ts = decode.user_times.pop_front().unwrap_or(self.fallback_ts);
                    self.note_ts(ts);
                    self.note_first_user_text(&text);
                    self.project_message("user", &text, ts, &item_key);
                }
            }
            "assistant" => {
                let content = object.get("content").unwrap_or(&Value::Null);
                let (texts, thinking, tool_calls) = extract_assistant_parts(content, &item_key);
                let ts = decode
                    .assistant_times
                    .pop_front()
                    .unwrap_or(self.fallback_ts);
                self.note_ts(ts);
                if let Some(text) = join_parts(texts) {
                    self.project_message("assistant", &text, ts, &item_key);
                    self.emit_message_settled(&item_key, ts, &text);
                }
                if let Some(thinking) = join_parts(thinking) {
                    self.emit_thinking(&item_key, ts, &thinking);
                }
                for call in tool_calls {
                    if call.call_id_missing {
                        self.stats.missing_tool_ids += 1;
                    }
                    let start_ts = decode
                        .tool_times
                        .get(&call.call_id)
                        .and_then(|(start, _)| *start)
                        .unwrap_or(ts);
                    self.note_ts(start_ts);
                    self.emit_tool_start(&call.call_id, call.name, call.args, start_ts);
                }
            }
            "tool" => self.process_legacy_tool_message(object, decode),
            _ => {
                self.stats.ignored_prompt_messages += 1;
            }
        }
    }

    fn process_legacy_tool_message(
        &mut self,
        object: &Map<String, Value>,
        decode: &mut LegacyRootDecode,
    ) {
        let content = object.get("content");
        let parts: Vec<Map<String, Value>> = match content {
            Some(Value::Array(items)) => {
                items.iter().filter_map(Value::as_object).cloned().collect()
            }
            Some(Value::Object(inner)) => vec![inner.clone()],
            _ => {
                if [
                    "toolCallId",
                    "tool_call_id",
                    "toolCallID",
                    "toolName",
                    "tool_name",
                ]
                .iter()
                .any(|key| object.contains_key(*key))
                {
                    vec![object.clone()]
                } else {
                    Vec::new()
                }
            }
        };
        for part in &parts {
            let Some(call_id) = [
                "toolCallId",
                "tool_call_id",
                "toolCallID",
                "callId",
                "call_id",
                "id",
            ]
            .iter()
            .find_map(|key| part.get(*key).and_then(Value::as_str).and_then(non_empty)) else {
                self.stats.missing_tool_ids += 1;
                continue;
            };
            let name = string_field(part, &["toolName", "tool_name", "name"]);
            let raw_result = part
                .get("result")
                .or_else(|| part.get("output"))
                .or_else(|| part.get("content"))
                .cloned()
                .unwrap_or(Value::Null);
            let output = tool_result_output(&raw_result);
            let outcome = cursor_outcome_from_part(part);
            let (failed, error) = match classify_tool_outcome(outcome.as_ref()) {
                Some((is_error, detail)) => {
                    if is_error {
                        (
                            true,
                            Some(detail.unwrap_or_else(|| output_preview(&output))),
                        )
                    } else {
                        (false, None)
                    }
                }
                None => {
                    let is_error = truthy(part.get("is_error")) || truthy(part.get("isError"));
                    if is_error {
                        let detail = part
                            .get("error")
                            .and_then(outcome_error_text)
                            .unwrap_or_else(|| output_preview(&output));
                        (true, Some(detail))
                    } else {
                        (false, None)
                    }
                }
            };
            let (start_ts, end_ts) = decode
                .tool_times
                .get(&call_id)
                .copied()
                .unwrap_or((None, None));
            let ts = end_ts.or(start_ts).unwrap_or(self.fallback_ts);
            self.note_ts(ts);
            self.emit_tool_finish(&call_id, name, ts, failed, Some(output), error);
        }
    }
}

fn parse_cursor_chat_store_candidate(
    candidate: &CursorStoreCandidate,
) -> Result<CursorTranscript, String> {
    let path = candidate.path.clone();
    let kind = match candidate.kind {
        CursorStoreKind::Acp => CursorStoreKind::Acp,
        _ => CursorStoreKind::Legacy,
    };
    let raw_session_id = candidate
        .session_id_hint
        .clone()
        .or_else(|| {
            path.parent()
                .and_then(|dir| dir.file_name())
                .and_then(|name| name.to_str())
                .map(str::to_string)
        })
        .filter(|id| !id.is_empty())
        .ok_or_else(|| format!("cursor chat store {} has no session id", path.display()))?;
    let (session_id, fit_warning) =
        fit_cursor_session_id(&raw_session_id, &format!("cursor store {}", path.display()));
    let mut extra_warnings: Vec<String> = Vec::new();
    if let Some(warning) = fit_warning {
        extra_warnings.push(warning);
    }
    if !is_safe_cursor_session_id(&raw_session_id) {
        extra_warnings.push(format!(
            "session dir name `{raw_session_id}` is not a safe cursor session basename"
        ));
    }

    let sidecar_path = candidate
        .sidecar_meta_path
        .clone()
        .or_else(|| readable_sidecar(&path));
    let sidecar = read_sidecar_meta(sidecar_path.as_deref()).unwrap_or_default();

    let store = read_chat_store(&path)?;
    if !store.meta_present {
        extra_warnings
            .push("chat store has no meta record; title/model/root blob unavailable".to_string());
    } else if !store.meta_decoded {
        extra_warnings.push("chat store meta record was not valid JSON or hex JSON".to_string());
    }
    if store.blobs.is_empty() {
        extra_warnings.push("chat store blobs table is empty; no conversation content".to_string());
    }
    let meta = store.meta.unwrap_or_default();
    let root_id = meta.latest_root_blob_id.clone();

    let seed_created = meta.created_at.or(sidecar.created_at);
    let seed_updated = sidecar.updated_at;
    let file_mtime = file_mtime_ms(&path);
    let mut builder = CursorBuilder::new(
        session_id,
        seed_created.unwrap_or(0),
        seed_updated.unwrap_or(0),
    );
    builder.set_fallback_ts(seed_created.unwrap_or(file_mtime));

    let mut decode = decode_legacy_root(root_id.as_deref(), &store.blobs, &mut builder.stats);
    if root_id.is_some() && !decode.decoded {
        extra_warnings.push(format!(
            "root blob {} was missing or did not decode as ConversationStateStructure protobuf",
            root_id.unwrap_or_default()
        ));
    } else if root_id.is_none() && !store.blobs.is_empty() {
        extra_warnings.push(
            "meta record has no latestRootBlobId; conversation blobs not decoded".to_string(),
        );
    }
    if let Some(start_ms) = decode.start_time_ms {
        builder.note_ts(start_ms);
        if builder.created_at == 0 {
            builder.set_fallback_ts(start_ms);
        }
    }

    for blob_id in decode.prompt_blob_ids.clone() {
        let Some(blob_bytes) = lookup_blob(&store.blobs, &blob_id) else {
            builder.stats.bad_blobs += 1;
            continue;
        };
        builder.stats.blobs_read += 1;
        match serde_json::from_slice::<Value>(blob_bytes) {
            Ok(value) => builder.process_legacy_prompt_json(&blob_id, &value, &mut decode),
            Err(_) => builder.stats.bad_blobs += 1,
        }
    }
    for (index, inline) in decode.inline_messages.clone().iter().enumerate() {
        let blob_id = format!("inline-{}", index + 1);
        builder.process_legacy_prompt_json(&blob_id, inline, &mut decode);
    }

    let cwd = sidecar.cwd.clone().or_else(|| {
        decode
            .workspace_uris
            .first()
            .and_then(|uri| uri_to_path(uri))
    });
    let explicit_title = sidecar.title.clone().or_else(|| {
        meta.name
            .clone()
            .filter(|name| name.trim() != CURSOR_DEFAULT_COMPOSER_NAME)
    });
    let model = meta
        .last_used_model
        .clone()
        .or_else(|| sidecar.model.clone());
    let metadata = build_cursor_metadata(
        kind,
        &path,
        &raw_session_id,
        candidate.workspace_hash.as_deref(),
    );
    Ok(builder.finish(
        path,
        kind,
        raw_session_id,
        cwd,
        explicit_title,
        model,
        metadata,
        file_mtime,
        extra_warnings,
    ))
}

// ---------------------------------------------------------------------------
// Desktop state.vscdb (cursorDiskKV / ItemTable)
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct StateDbRaw {
    path: PathBuf,
    workspace_cwd: Option<String>,
    composers: BTreeMap<String, Value>,
    bubbles: BTreeMap<String, Vec<(String, Value)>>,
    agent_blobs: HashMap<String, Vec<u8>>,
    checkpoints: BTreeMap<String, String>,
    composer_list: Vec<Map<String, Value>>,
    chatdata: Vec<Value>,
    warnings: Vec<String>,
}

#[derive(Debug, Clone, Default)]
struct ComposerEnrichment {
    name: Option<String>,
    model: Option<String>,
    cwd: Option<String>,
    created_at: Option<i64>,
    updated_at: Option<i64>,
}

fn trim_json_bytes(bytes: &[u8]) -> &[u8] {
    let mut slice = bytes;
    if slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
        slice = &slice[3..];
    }
    let mut start = 0usize;
    while start < slice.len() && (slice[start] == 0 || slice[start].is_ascii_whitespace()) {
        start += 1;
    }
    let mut end = slice.len();
    while end > start && (slice[end - 1] == 0 || slice[end - 1].is_ascii_whitespace()) {
        end -= 1;
    }
    &slice[start..end]
}

fn json_from_bytes(bytes: &[u8]) -> Result<Value, serde_json::Error> {
    serde_json::from_slice(trim_json_bytes(bytes))
}

fn read_kv_rows(conn: &Connection, table: &str) -> Result<Vec<(String, Vec<u8>)>, rusqlite::Error> {
    let try_sql = |sql: &str| -> Result<Vec<(String, Vec<u8>)>, rusqlite::Error> {
        let mut stmt = conn.prepare(sql)?;
        let mut rows = stmt.query([])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let Some(key) = row_value_to_string(row, 0) else {
                continue;
            };
            out.push((key, row_value_to_bytes(row, 1).unwrap_or_default()));
        }
        Ok(out)
    };
    let escaped = table.replace('"', "\"\"");
    let ordered = format!("SELECT key, value FROM \"{escaped}\" ORDER BY rowid");
    match try_sql(&ordered) {
        Ok(rows) => Ok(rows),
        Err(_) => try_sql(&format!("SELECT key, value FROM \"{escaped}\"")),
    }
}

fn collect_composer_list_entries(value: &Value, out: &mut Vec<Map<String, Value>>) {
    let container_keys = [
        "allComposers",
        "composers",
        "history",
        "composerList",
        "items",
    ];
    match value {
        Value::Object(object) => {
            let has_arrays = container_keys
                .iter()
                .any(|key| matches!(object.get(*key), Some(Value::Array(_))));
            if !has_arrays
                && (object.contains_key("composerId")
                    || object.contains_key("composer_id")
                    || object.contains_key("id"))
            {
                out.push(object.clone());
            }
            for key in container_keys {
                if let Some(Value::Array(items)) = object.get(key) {
                    for item in items {
                        if let Some(entry) = item.as_object() {
                            out.push(entry.clone());
                        }
                    }
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                if let Some(entry) = item.as_object() {
                    out.push(entry.clone());
                }
            }
        }
        _ => {}
    }
}

fn composer_model(object: &Map<String, Value>) -> Option<String> {
    if let Some(model_config) = object.get("modelConfig").and_then(Value::as_object)
        && let Some(model) = string_field(model_config, &["modelName", "modelId", "model"])
    {
        return Some(model);
    }
    string_field(object, &["model", "lastUsedModel", "modelName"])
}

fn workspace_identifier_cwd(object: &Map<String, Value>) -> Option<String> {
    if let Some(identifier) = object.get("workspaceIdentifier").and_then(Value::as_object) {
        if let Some(uri) = identifier.get("uri").and_then(Value::as_object)
            && let Some(path) = string_field(uri, &["fsPath", "fs_path", "path"])
            && let Some(converted) = uri_to_path(&path)
        {
            return Some(converted);
        }
        if let Some(path) = string_field(identifier, &["path", "fsPath", "fs_path"])
            && let Some(converted) = uri_to_path(&path)
        {
            return Some(converted);
        }
    }
    for key in ["workspacePath", "workspace_path", "cwd", "path"] {
        if let Some(text) = string_field(object, &[key])
            && let Some(converted) = uri_to_path(&text)
        {
            return Some(converted);
        }
    }
    None
}

fn read_state_db(candidate: &CursorStoreCandidate) -> Result<StateDbRaw, String> {
    let path = candidate.path.clone();
    let conn = open_sqlite_read_only(&path, 2_000).ok_or_else(|| {
        format!(
            "cannot open Cursor state database {} read-only (busy or unreadable)",
            path.display()
        )
    })?;
    let has_kv = table_exists(&conn, "cursorDiskKV");
    let has_item = table_exists(&conn, "ItemTable");
    if !has_kv && !has_item {
        return Err(format!(
            "not a Cursor state database (no cursorDiskKV or ItemTable table): {}",
            path.display()
        ));
    }
    let mut raw = StateDbRaw {
        path: path.clone(),
        workspace_cwd: candidate.workspace_cwd.clone(),
        ..Default::default()
    };
    let mut malformed_rows: u64 = 0;
    let mut malformed_bubbles: u64 = 0;

    if has_kv {
        let rows = read_kv_rows(&conn, "cursorDiskKV").unwrap_or_default();
        for (key, data) in rows {
            if let Some(composer_id) = key.strip_prefix("composerData:") {
                let composer_id = composer_id.trim();
                if composer_id.is_empty() {
                    malformed_rows += 1;
                    continue;
                }
                match json_from_bytes(&data) {
                    Ok(Value::Object(object)) => {
                        raw.composers
                            .insert(composer_id.to_string(), Value::Object(object));
                    }
                    _ => malformed_rows += 1,
                }
            } else if let Some(rest) = key.strip_prefix("bubbleId:") {
                let Some((composer_id, bubble_id)) = rest.split_once(':') else {
                    malformed_bubbles += 1;
                    continue;
                };
                if composer_id.is_empty() || bubble_id.is_empty() {
                    malformed_bubbles += 1;
                    continue;
                }
                match json_from_bytes(&data) {
                    Ok(value @ Value::Object(_)) => {
                        raw.bubbles
                            .entry(composer_id.to_string())
                            .or_default()
                            .push((bubble_id.to_string(), value));
                    }
                    _ => malformed_bubbles += 1,
                }
            } else if let Some(blob_id) = key.strip_prefix("agentKv:blob:") {
                let blob_id = blob_id.trim().to_ascii_lowercase();
                if !blob_id.is_empty() {
                    raw.agent_blobs.insert(blob_id, data);
                }
            } else if let Some(composer_id) = key.strip_prefix("agentKv:checkpoint:") {
                let composer_id = composer_id.trim();
                let text = String::from_utf8_lossy(&data);
                let root_id = text
                    .trim_matches(|c: char| c.is_whitespace() || c == '\0' || c == '"')
                    .to_string();
                if !composer_id.is_empty() && !root_id.is_empty() {
                    raw.checkpoints.insert(composer_id.to_string(), root_id);
                }
            }
        }
    }

    if has_item {
        let rows = read_kv_rows(&conn, "ItemTable").unwrap_or_default();
        for (key, data) in rows {
            let is_composer_list = key == "composer.composerData"
                || key.ends_with(".composerData") && key.contains("composer");
            let is_chatdata = key == "workbench.panel.aichat.view.aichat.chatdata"
                || key.starts_with("workbench.panel.aichat.view.aichat.chatdata.")
                || (key.contains("aichat") && key.contains("chatdata"));
            if is_composer_list {
                match json_from_bytes(&data) {
                    Ok(value) => collect_composer_list_entries(&value, &mut raw.composer_list),
                    Err(_) => malformed_rows += 1,
                }
            } else if is_chatdata {
                match json_from_bytes(&data) {
                    Ok(value) => raw.chatdata.push(value),
                    Err(_) => malformed_rows += 1,
                }
            }
        }
    }

    if malformed_rows > 0 {
        raw.warnings.push(format!(
            "skipped {malformed_rows} malformed cursorDiskKV/ItemTable row(s) in {}",
            path.display()
        ));
    }
    if malformed_bubbles > 0 {
        raw.warnings.push(format!(
            "skipped {malformed_bubbles} malformed bubble row(s) in {}",
            path.display()
        ));
    }
    Ok(raw)
}

fn merge_composer_enrichment(raw: &StateDbRaw, map: &mut HashMap<String, ComposerEnrichment>) {
    for entry in &raw.composer_list {
        let Some(id) = string_field(entry, &["composerId", "composer_id", "id"]) else {
            continue;
        };
        let enrichment = map.entry(id).or_default();
        if enrichment.name.is_none() {
            enrichment.name = string_field(entry, &["name", "title"])
                .filter(|name| name != CURSOR_DEFAULT_COMPOSER_NAME);
        }
        if enrichment.model.is_none() {
            enrichment.model = composer_model(entry);
        }
        if enrichment.cwd.is_none() {
            enrichment.cwd = workspace_identifier_cwd(entry).or_else(|| raw.workspace_cwd.clone());
        }
        if enrichment.created_at.is_none() {
            enrichment.created_at =
                number_field(entry, &["createdAt", "createdAtMs", "created_at"]);
        }
        if enrichment.updated_at.is_none() {
            enrichment.updated_at =
                number_field(entry, &["lastUpdatedAt", "updatedAt", "updated_at"]);
        }
    }
}

enum ComposerRoot {
    BlobId(String),
    Bytes(Vec<u8>),
}

fn try_decode_base64(input: &str) -> Option<Vec<u8>> {
    let cleaned: String = input.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.is_empty() {
        return None;
    }
    let mut padded = cleaned;
    while !padded.len().is_multiple_of(4) {
        padded.push('=');
    }
    decode_base64(&padded)
}

fn composer_conversation_root(
    composer: Option<&Map<String, Value>>,
    checkpoint: Option<&String>,
    blobs: &HashMap<String, Vec<u8>>,
) -> Option<ComposerRoot> {
    if let Some(composer) = composer {
        if let Some(state) = composer.get("conversationState")
            && !state.is_null()
        {
            match state {
                Value::String(text) => {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        if trimmed.len() % 2 == 0
                            && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit())
                            && let Ok(bytes) = hex::decode(trimmed)
                            && parse_proto_fields(&bytes).is_some()
                        {
                            return Some(ComposerRoot::Bytes(bytes));
                        }
                        if lookup_blob(blobs, trimmed).is_some() {
                            return Some(ComposerRoot::BlobId(trimmed.to_string()));
                        }
                        if let Some(bytes) = try_decode_base64(trimmed)
                            && parse_proto_fields(&bytes).is_some()
                        {
                            return Some(ComposerRoot::Bytes(bytes));
                        }
                    }
                }
                Value::Object(object) => {
                    for key in ["rootBlobId", "latestRootBlobId", "blobId", "checkpoint"] {
                        if let Some(id) =
                            object.get(key).and_then(Value::as_str).and_then(non_empty)
                        {
                            return Some(ComposerRoot::BlobId(id.trim().to_string()));
                        }
                    }
                }
                _ => {}
            }
        }
        for key in ["latestRootBlobId", "rootBlobId"] {
            if let Some(id) = composer
                .get(key)
                .and_then(Value::as_str)
                .and_then(non_empty)
            {
                return Some(ComposerRoot::BlobId(id.trim().to_string()));
            }
        }
    }
    checkpoint
        .filter(|id| !id.is_empty())
        .map(|id| ComposerRoot::BlobId(id.clone()))
}

// -- Bubble decoding --------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolFinishState {
    Pending,
    Completed,
    Failed,
}

fn role_from_str(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "user" | "human" | "me" => Some("user"),
        "2" | "assistant" | "ai" | "bot" | "model" => Some("assistant"),
        _ => None,
    }
}

fn bubble_role(object: &Map<String, Value>) -> Option<&'static str> {
    if let Some(ty) = object.get("type") {
        match ty {
            Value::Number(number) => {
                if number.as_i64() == Some(1) {
                    return Some("user");
                }
                if number.as_i64() == Some(2) {
                    return Some("assistant");
                }
                if let Some(float) = number.as_f64() {
                    if (float - 1.0).abs() < f64::EPSILON {
                        return Some("user");
                    }
                    if (float - 2.0).abs() < f64::EPSILON {
                        return Some("assistant");
                    }
                }
                return None;
            }
            Value::String(text) => return role_from_str(text),
            _ => {}
        }
    }
    if let Some(role) = object.get("role").and_then(Value::as_str) {
        return role_from_str(role);
    }
    if truthy(object.get("isUser")) {
        return Some("user");
    }
    if truthy(object.get("isAssistant")) {
        return Some("assistant");
    }
    None
}

fn value_to_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => non_empty(text),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(text) = value_to_text(item) {
                    parts.push(text);
                }
            }
            join_parts(parts)
        }
        Value::Object(object) => object
            .get("text")
            .or_else(|| object.get("content"))
            .or_else(|| object.get("value"))
            .and_then(value_to_text),
        _ => None,
    }
}

fn extract_bubble_text(object: &Map<String, Value>) -> Option<String> {
    for key in ["text", "richText", "rich_text", "content", "message"] {
        if let Some(value) = object.get(key)
            && let Some(text) = value_to_text(value)
        {
            if let Some(query) = extract_user_query_tag(&text) {
                return Some(query);
            }
            return Some(text);
        }
    }
    None
}

fn thinking_value_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => non_empty(text),
        Value::Object(object) => object
            .get("text")
            .or_else(|| object.get("thinking"))
            .or_else(|| object.get("content"))
            .and_then(thinking_value_text),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(text) = thinking_value_text(item) {
                    parts.push(text);
                }
            }
            join_parts(parts)
        }
        _ => None,
    }
}

fn extract_bubble_thinking(object: &Map<String, Value>) -> Option<String> {
    for key in [
        "thinking",
        "allThinkingBlocks",
        "thinkingBlocks",
        "reasoning",
    ] {
        if let Some(value) = object.get(key)
            && !value.is_null()
            && let Some(text) = thinking_value_text(value)
        {
            return Some(text);
        }
    }
    None
}

fn classify_status_word(raw: &str) -> Option<ToolFinishState> {
    let lower = raw.trim().to_ascii_lowercase().replace(['-', ' '], "_");
    if lower.is_empty() {
        return None;
    }
    if lower.contains("error")
        || lower.contains("fail")
        || lower.contains("reject")
        || lower.contains("cancel")
        || lower.contains("abort")
        || lower.contains("denied")
        || lower.contains("timeout")
    {
        return Some(ToolFinishState::Failed);
    }
    if lower.contains("success")
        || lower.contains("complete")
        || lower.contains("done")
        || lower == "ok"
        || lower.contains("finish")
    {
        return Some(ToolFinishState::Completed);
    }
    if lower.contains("pending")
        || lower.contains("running")
        || lower.contains("in_progress")
        || lower.contains("started")
        || lower.contains("waiting")
        || lower.contains("streaming")
        || lower.contains("queued")
    {
        return Some(ToolFinishState::Pending);
    }
    None
}

fn tool_record_state_word(object: &Map<String, Value>) -> Option<ToolFinishState> {
    for key in ["status", "state", "resultStatus"] {
        if let Some(status) = object.get(key) {
            match status {
                Value::String(text) => {
                    if let Some(state) = classify_status_word(text) {
                        return Some(state);
                    }
                }
                Value::Number(number) => {
                    let code = number.as_i64().unwrap_or(0);
                    if code == 1 {
                        return Some(ToolFinishState::Completed);
                    }
                    if (2..=4).contains(&code) {
                        return Some(ToolFinishState::Failed);
                    }
                    if code == 0 {
                        return Some(ToolFinishState::Pending);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

fn determine_tool_state(object: &Map<String, Value>, outcome: Option<&Value>) -> ToolFinishState {
    let status_state = tool_record_state_word(object);
    let outcome_state = classify_tool_outcome(outcome);
    if let Some((is_error, _)) = &outcome_state
        && matches!(status_state, None | Some(ToolFinishState::Pending))
    {
        return if *is_error {
            ToolFinishState::Failed
        } else {
            ToolFinishState::Completed
        };
    }
    if let Some(state) = status_state {
        return state;
    }
    if let Some((is_error, _)) = outcome_state {
        return if is_error {
            ToolFinishState::Failed
        } else {
            ToolFinishState::Completed
        };
    }
    if truthy(object.get("aborted"))
        || truthy(object.get("is_error"))
        || truthy(object.get("isError"))
    {
        return ToolFinishState::Failed;
    }
    if truthy(object.get("error")) {
        return ToolFinishState::Failed;
    }
    if let Some(decision) = object.get("userDecision").and_then(Value::as_str) {
        let lower = decision.trim().to_ascii_lowercase();
        if lower.contains("reject") || lower.contains("declin") || lower.contains("denied") {
            return ToolFinishState::Failed;
        }
    }
    if ["result", "output", "toolResult"]
        .iter()
        .any(|key| object.get(*key).is_some_and(|value| !value.is_null()))
    {
        return ToolFinishState::Completed;
    }
    ToolFinishState::Pending
}

impl CursorBuilder {
    fn process_bubble(&mut self, bubble_id: &str, bubble: &Value, fallback_ts: i64) {
        self.stats.bubbles += 1;
        let Some(object) = bubble.as_object() else {
            self.stats.malformed_bubbles += 1;
            return;
        };
        let parsed_ts = object_timestamp(
            object,
            &["createdAt", "timestamp", "created_at", "ts", "time"],
        );
        let ts = parsed_ts.unwrap_or(fallback_ts);
        let Some(role) = bubble_role(object) else {
            self.stats.ignored_bubbles += 1;
            return;
        };
        if truthy(object.get("error")) {
            self.stats.error_bubbles += 1;
            return;
        }
        if let Some(parsed) = parsed_ts {
            self.note_ts(parsed);
        }
        if object
            .get("codeBlocks")
            .and_then(Value::as_array)
            .is_some_and(|blocks| !blocks.is_empty())
        {
            self.stats.code_blocks_ignored += 1;
        }
        let text = extract_bubble_text(object);
        let thinking = extract_bubble_thinking(object);
        if role == "user" {
            if let Some(text) = text {
                self.note_first_user_text(&text);
                self.project_message("user", &text, ts, bubble_id);
            }
        } else if let Some(text) = text {
            self.project_message("assistant", &text, ts, bubble_id);
            self.emit_message_settled(bubble_id, ts, &text);
        }
        if let Some(thinking) = thinking {
            self.emit_thinking(bubble_id, ts, &thinking);
        }
        self.process_bubble_tools(bubble_id, object, ts);
    }

    fn process_bubble_tools(&mut self, bubble_id: &str, object: &Map<String, Value>, ts: i64) {
        if let Some(value) = object.get("toolFormerData")
            && !value.is_null()
        {
            match parse_tool_former_value(value) {
                Some(Value::Array(items)) => {
                    for (index, item) in items.iter().enumerate() {
                        if let Some(item_object) = item.as_object() {
                            self.process_tool_call_record(bubble_id, item_object, index, ts);
                        } else {
                            self.stats.malformed_bubbles += 1;
                        }
                    }
                }
                Some(Value::Object(item)) => self.process_tool_call_record(bubble_id, &item, 0, ts),
                Some(_) => self.stats.malformed_bubbles += 1,
                None => {
                    let empty_string =
                        matches!(value, Value::String(text) if text.trim().is_empty());
                    if !empty_string {
                        self.stats.malformed_bubbles += 1;
                    }
                }
            }
        }
        for key in ["toolCalls", "tool_calls", "tool_call"] {
            if let Some(value) = object.get(key) {
                match value {
                    Value::Array(items) => {
                        for (index, item) in items.iter().enumerate() {
                            if let Some(item_object) = item.as_object() {
                                self.process_tool_call_record(bubble_id, item_object, index, ts);
                            }
                        }
                    }
                    Value::Object(item) => self.process_tool_call_record(bubble_id, item, 0, ts),
                    _ => {}
                }
            }
        }
        if let Some(value) = object.get("toolResults") {
            match value {
                Value::Array(items) => {
                    for (index, item) in items.iter().enumerate() {
                        if let Some(item_object) = item.as_object() {
                            self.process_tool_result_item(bubble_id, item_object, index, ts);
                        }
                    }
                }
                Value::Object(item) => {
                    let direct = [
                        "name",
                        "toolName",
                        "tool_name",
                        "toolCallId",
                        "tool_call_id",
                        "callId",
                        "call_id",
                        "id",
                    ]
                    .iter()
                    .any(|key| item.contains_key(*key));
                    if direct {
                        self.process_tool_result_item(bubble_id, item, 0, ts);
                    } else {
                        for (index, (key, inner)) in item.iter().enumerate() {
                            if let Some(inner_object) = inner.as_object() {
                                let mut copy = inner_object.clone();
                                copy.entry("toolCallId".to_string())
                                    .or_insert_with(|| json!(key));
                                self.process_tool_result_item(bubble_id, &copy, index, ts);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    fn process_tool_call_record(
        &mut self,
        bubble_id: &str,
        object: &Map<String, Value>,
        index: usize,
        bubble_ts: i64,
    ) {
        let name = string_field(object, &["name", "toolName", "tool_name", "tool"]).or_else(|| {
            object
                .get("function")
                .and_then(Value::as_object)
                .and_then(|function| string_field(function, &["name"]))
        });
        let explicit_id = [
            "toolCallId",
            "tool_call_id",
            "toolCallID",
            "callId",
            "call_id",
            "id",
        ]
        .iter()
        .find_map(|key| object.get(*key).and_then(Value::as_str).and_then(non_empty));
        let has_payload = [
            "params",
            "args",
            "input",
            "arguments",
            "rawArgs",
            "result",
            "output",
        ]
        .iter()
        .any(|key| object.get(*key).is_some_and(|value| !value.is_null()));
        if name.is_none() && explicit_id.is_none() && !has_payload {
            return;
        }
        let call_id = match explicit_id {
            Some(id) => id.trim().to_string(),
            None => {
                self.stats.missing_tool_ids += 1;
                format!("cursor-tool-{bubble_id}-{}", index + 1)
            }
        };
        let input = ["params", "args", "input", "arguments", "rawArgs"]
            .iter()
            .find_map(|key| object.get(*key).filter(|value| !value.is_null()))
            .map(parse_maybe_json_value)
            .unwrap_or_else(|| json!({}));
        let started_ts = object_timestamp(
            object,
            &[
                "startedAt",
                "startTime",
                "started_at",
                "createdAt",
                "timestamp",
            ],
        )
        .unwrap_or(bubble_ts);
        let completed_ts = object_timestamp(
            object,
            &[
                "completedAt",
                "finishedAt",
                "endTime",
                "endedAt",
                "updatedAt",
                "completed_at",
            ],
        )
        .unwrap_or(bubble_ts);
        let outcome = object
            .get("outcome")
            .or_else(|| object.get("toolOutcome"))
            .or_else(|| object.get("resultOutcome"))
            .cloned();
        let output = ["result", "output", "toolResult"]
            .iter()
            .find_map(|key| object.get(*key).filter(|value| !value.is_null()))
            .map(parse_maybe_json_value);
        let state = determine_tool_state(object, outcome.as_ref());
        self.note_ts(started_ts);
        self.emit_tool_start(&call_id, name.clone(), input, started_ts);
        match state {
            ToolFinishState::Pending => {}
            ToolFinishState::Completed => {
                self.note_ts(completed_ts);
                self.emit_tool_finish(&call_id, name, completed_ts, false, output, None);
            }
            ToolFinishState::Failed => {
                let error_text = outcome
                    .as_ref()
                    .and_then(|value| classify_tool_outcome(Some(value)))
                    .and_then(|(_, message)| message)
                    .or_else(|| object.get("error").and_then(outcome_error_text))
                    .or_else(|| object.get("userDecision").and_then(outcome_error_text))
                    .or_else(|| output.as_ref().map(output_preview))
                    .unwrap_or_else(|| "tool failed".to_string());
                self.note_ts(completed_ts);
                self.emit_tool_finish(&call_id, name, completed_ts, true, output, Some(error_text));
            }
        }
    }

    fn process_tool_result_item(
        &mut self,
        bubble_id: &str,
        object: &Map<String, Value>,
        index: usize,
        bubble_ts: i64,
    ) {
        let name = string_field(object, &["name", "toolName", "tool_name", "tool"]);
        let explicit_id = [
            "toolCallId",
            "tool_call_id",
            "toolCallID",
            "callId",
            "call_id",
            "id",
        ]
        .iter()
        .find_map(|key| object.get(*key).and_then(Value::as_str).and_then(non_empty));
        if name.is_none() && explicit_id.is_none() {
            return;
        }
        let call_id = match explicit_id {
            Some(id) => id.trim().to_string(),
            None => {
                self.stats.missing_tool_ids += 1;
                format!("cursor-tool-{bubble_id}-result-{}", index + 1)
            }
        };
        let raw_result = object
            .get("result")
            .or_else(|| object.get("output"))
            .or_else(|| object.get("content"))
            .cloned()
            .unwrap_or(Value::Null);
        let output = tool_result_output(&raw_result);
        let outcome = cursor_outcome_from_part(object).or_else(|| object.get("outcome").cloned());
        let failed = match classify_tool_outcome(outcome.as_ref()) {
            Some((is_error, _)) => is_error,
            None => {
                truthy(object.get("is_error"))
                    || truthy(object.get("isError"))
                    || truthy(object.get("error"))
                    || matches!(
                        tool_record_state_word(object),
                        Some(ToolFinishState::Failed)
                    )
            }
        };
        let error = if failed {
            Some(
                outcome
                    .as_ref()
                    .and_then(|value| classify_tool_outcome(Some(value)))
                    .and_then(|(_, message)| message)
                    .or_else(|| object.get("error").and_then(outcome_error_text))
                    .unwrap_or_else(|| output_preview(&output)),
            )
        } else {
            None
        };
        let ts = object_timestamp(
            object,
            &["createdAt", "timestamp", "completedAt", "updatedAt"],
        )
        .unwrap_or(bubble_ts);
        self.note_ts(ts);
        self.emit_tool_finish(&call_id, name, ts, failed, Some(output), error);
    }
}

fn chat_messages_array(object: &Map<String, Value>) -> Option<&Vec<Value>> {
    for key in [
        "chatHistory",
        "messages",
        "history",
        "bubbles",
        "conversation",
    ] {
        if let Some(Value::Array(items)) = object.get(key) {
            return Some(items);
        }
    }
    None
}

fn build_chatdata_sessions(
    raw: &StateDbRaw,
    file_mtime: i64,
) -> (Vec<CursorTranscript>, Vec<String>) {
    let mut sessions: Vec<CursorTranscript> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut empty_tabs: u64 = 0;
    let mut malformed_rows: u64 = 0;
    for value in &raw.chatdata {
        let tabs: Vec<&Value> = match value {
            Value::Object(object) => {
                if let Some(Value::Array(items)) =
                    object.get("tabs").or_else(|| object.get("chats"))
                {
                    items.iter().collect()
                } else if chat_messages_array(object).is_some() {
                    vec![value]
                } else {
                    malformed_rows += 1;
                    continue;
                }
            }
            Value::Array(items) => items.iter().collect(),
            _ => {
                malformed_rows += 1;
                continue;
            }
        };
        for (tab_index, tab_value) in tabs.iter().enumerate() {
            let Some(tab) = tab_value.as_object() else {
                malformed_rows += 1;
                continue;
            };
            let Some(messages) = chat_messages_array(tab) else {
                empty_tabs += 1;
                continue;
            };
            if messages.is_empty() {
                empty_tabs += 1;
                continue;
            }
            let raw_session_id =
                string_field(tab, &["chatId", "threadId", "tabId", "composerId", "id"])
                    .filter(|id| !id.is_empty())
                    .unwrap_or_else(|| format!("chat-{}", tab_index + 1));
            let (session_id, fit_warning) = fit_cursor_session_id(
                &raw_session_id,
                &format!("cursor chatdata {}", raw.path.display()),
            );
            let mut extra_warnings = Vec::new();
            if let Some(warning) = fit_warning {
                extra_warnings.push(warning);
            }
            let seed_created = number_field(
                tab,
                &["createdAt", "createdAtMs", "created_at", "timestamp"],
            )
            .or_else(|| {
                messages.iter().find_map(|message| {
                    message.as_object().and_then(|object| {
                        object_timestamp(
                            object,
                            &["timestamp", "createdAt", "created_at", "ts", "time"],
                        )
                    })
                })
            });
            let seed_updated = number_field(tab, &["lastUpdatedAt", "updatedAt", "updated_at"]);
            let mut builder = CursorBuilder::new(
                session_id,
                seed_created.unwrap_or(0),
                seed_updated.unwrap_or(0),
            );
            builder.set_fallback_ts(seed_created.unwrap_or(file_mtime));
            let mut current_ts = builder.fallback_ts;
            for (index, message) in messages.iter().enumerate() {
                if let Some(object) = message.as_object()
                    && let Some(ts) = object_timestamp(
                        object,
                        &["timestamp", "createdAt", "created_at", "ts", "time"],
                    )
                {
                    current_ts = ts;
                }
                let bubble_id = message
                    .get("bubbleId")
                    .or_else(|| message.get("id"))
                    .and_then(Value::as_str)
                    .and_then(non_empty)
                    .unwrap_or_else(|| format!("msg-{}", index + 1));
                builder.process_bubble(&bubble_id, message, current_ts);
            }
            let explicit_title = string_field(tab, &["title", "name"]);
            let model = composer_model(tab);
            let cwd = workspace_identifier_cwd(tab).or_else(|| raw.workspace_cwd.clone());
            let metadata =
                build_cursor_metadata(CursorStoreKind::ChatData, &raw.path, &raw_session_id, None);
            sessions.push(builder.finish(
                raw.path.clone(),
                CursorStoreKind::ChatData,
                raw_session_id,
                cwd,
                explicit_title,
                model,
                metadata,
                file_mtime,
                extra_warnings,
            ));
        }
    }
    if empty_tabs > 0 {
        warnings.push(format!(
            "skipped {empty_tabs} empty Cursor Chat panel tab(s) in {}",
            raw.path.display()
        ));
    }
    if malformed_rows > 0 {
        warnings.push(format!(
            "skipped {malformed_rows} malformed Cursor Chat panel row(s) in {}",
            raw.path.display()
        ));
    }
    (sessions, warnings)
}

fn build_state_sessions(
    raw: &StateDbRaw,
    enrichment: &HashMap<String, ComposerEnrichment>,
) -> (Vec<CursorTranscript>, Vec<String>) {
    let mut sessions: Vec<CursorTranscript> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let file_mtime = file_mtime_ms(&raw.path);
    let mut composer_ids: BTreeSet<String> = BTreeSet::new();
    composer_ids.extend(raw.composers.keys().cloned());
    composer_ids.extend(raw.bubbles.keys().cloned());
    composer_ids.extend(raw.checkpoints.keys().cloned());
    for composer_id in composer_ids {
        let composer_value = raw.composers.get(&composer_id);
        let composer = composer_value.and_then(Value::as_object);
        let enrichment_for = enrichment.get(&composer_id);
        let (session_id, fit_warning) =
            fit_cursor_session_id(&composer_id, &format!("cursor composer {composer_id}"));
        let mut extra_warnings = Vec::new();
        if let Some(warning) = fit_warning {
            extra_warnings.push(warning);
        }
        let seed_created = composer
            .and_then(|object| number_field(object, &["createdAt", "createdAtMs", "created_at"]))
            .or_else(|| enrichment_for.and_then(|entry| entry.created_at));
        let seed_updated = composer
            .and_then(|object| number_field(object, &["lastUpdatedAt", "updatedAt", "updated_at"]))
            .or_else(|| enrichment_for.and_then(|entry| entry.updated_at));
        let mut builder = CursorBuilder::new(
            session_id,
            seed_created.unwrap_or(0),
            seed_updated.unwrap_or(0),
        );
        builder.set_fallback_ts(seed_created.unwrap_or(file_mtime));

        if let Some(bubble_list) = raw
            .bubbles
            .get(&composer_id)
            .filter(|list| !list.is_empty())
        {
            let mut current_ts = builder.fallback_ts;
            for (bubble_id, bubble) in bubble_list {
                if let Some(object) = bubble.as_object()
                    && let Some(ts) = object_timestamp(
                        object,
                        &["createdAt", "timestamp", "created_at", "ts", "time"],
                    )
                {
                    current_ts = ts;
                }
                builder.process_bubble(bubble_id, bubble, current_ts);
            }
        } else {
            let root = composer_conversation_root(
                composer,
                raw.checkpoints.get(&composer_id),
                &raw.agent_blobs,
            );
            let mut decode = match root {
                Some(ComposerRoot::BlobId(id)) => {
                    decode_legacy_root(Some(&id), &raw.agent_blobs, &mut builder.stats)
                }
                Some(ComposerRoot::Bytes(bytes)) => {
                    decode_root_proto_bytes(&bytes, &raw.agent_blobs, &mut builder.stats)
                }
                None => LegacyRootDecode::default(),
            };
            let mut used_inline = false;
            if decode.decoded {
                if let Some(start_ms) = decode.start_time_ms {
                    builder.note_ts(start_ms);
                    if builder.created_at == 0 {
                        builder.set_fallback_ts(start_ms);
                    }
                }
                for blob_id in decode.prompt_blob_ids.clone() {
                    let Some(bytes) = lookup_blob(&raw.agent_blobs, &blob_id) else {
                        builder.stats.bad_blobs += 1;
                        continue;
                    };
                    builder.stats.blobs_read += 1;
                    match serde_json::from_slice::<Value>(trim_json_bytes(bytes)) {
                        Ok(value) => {
                            builder.process_legacy_prompt_json(&blob_id, &value, &mut decode)
                        }
                        Err(_) => builder.stats.bad_blobs += 1,
                    }
                }
                for (index, inline) in decode.inline_messages.clone().iter().enumerate() {
                    builder.process_legacy_prompt_json(
                        &format!("inline-{}", index + 1),
                        inline,
                        &mut decode,
                    );
                }
                used_inline = true;
            }
            if !used_inline && let Some(composer) = composer {
                for key in ["messages", "bubbles", "conversation", "chatHistory"] {
                    if let Some(Value::Array(items)) = composer.get(key) {
                        if items.is_empty() {
                            continue;
                        }
                        let mut current_ts = builder.fallback_ts;
                        for (index, item) in items.iter().enumerate() {
                            if let Some(object) = item.as_object()
                                && let Some(ts) = object_timestamp(
                                    object,
                                    &["createdAt", "timestamp", "created_at", "ts", "time"],
                                )
                            {
                                current_ts = ts;
                            }
                            let bubble_id = item
                                .get("bubbleId")
                                .or_else(|| item.get("id"))
                                .and_then(Value::as_str)
                                .and_then(non_empty)
                                .unwrap_or_else(|| format!("inline-{}", index + 1));
                            builder.process_bubble(&bubble_id, item, current_ts);
                        }
                        break;
                    }
                }
            }
        }

        let explicit_title = composer
            .and_then(|object| {
                string_field(object, &["name", "title"])
                    .filter(|name| name != CURSOR_DEFAULT_COMPOSER_NAME)
            })
            .or_else(|| enrichment_for.and_then(|entry| entry.name.clone()));
        let model = composer
            .and_then(composer_model)
            .or_else(|| enrichment_for.and_then(|entry| entry.model.clone()));
        let cwd = composer
            .and_then(workspace_identifier_cwd)
            .or_else(|| enrichment_for.and_then(|entry| entry.cwd.clone()))
            .or_else(|| raw.workspace_cwd.clone());
        let metadata =
            build_cursor_metadata(CursorStoreKind::StateDb, &raw.path, &composer_id, None);
        sessions.push(builder.finish(
            raw.path.clone(),
            CursorStoreKind::StateDb,
            composer_id,
            cwd,
            explicit_title,
            model,
            metadata,
            file_mtime,
            extra_warnings,
        ));
    }
    let (chat_sessions, chat_warnings) = build_chatdata_sessions(raw, file_mtime);
    sessions.extend(chat_sessions);
    warnings.extend(chat_warnings);
    (sessions, warnings)
}

// ---------------------------------------------------------------------------
// Parse orchestration + import
// ---------------------------------------------------------------------------

fn dedupe_cursor_transcripts(
    transcripts: Vec<CursorTranscript>,
    warnings: &mut Vec<String>,
) -> Vec<CursorTranscript> {
    let mtimes: Vec<i64> = transcripts
        .iter()
        .map(|transcript| file_mtime_ms(&transcript.path))
        .collect();
    let mut keep = vec![true; transcripts.len()];
    let mut best: HashMap<String, usize> = HashMap::new();
    for (idx, transcript) in transcripts.iter().enumerate() {
        match best.get(&transcript.session_id).copied() {
            None => {
                best.insert(transcript.session_id.clone(), idx);
            }
            Some(prev) => {
                let cur_better = transcript.messages.len() > transcripts[prev].messages.len()
                    || (transcript.messages.len() == transcripts[prev].messages.len()
                        && (mtimes[idx] > mtimes[prev]
                            || (mtimes[idx] == mtimes[prev]
                                && transcript.path < transcripts[prev].path)));
                if cur_better {
                    keep[prev] = false;
                    best.insert(transcript.session_id.clone(), idx);
                } else {
                    keep[idx] = false;
                }
            }
        }
    }
    let mut out = Vec::with_capacity(transcripts.len());
    for (idx, transcript) in transcripts.into_iter().enumerate() {
        if keep[idx] {
            out.push(transcript);
        } else {
            warnings.push(format!(
                "duplicate cursor session id `{}`: skipped store {}",
                transcript.session_id,
                transcript.path.display()
            ));
        }
    }
    out
}

/// Scan and parse every Cursor session under `root`.
pub fn parse_cursor_transcripts(root: &Path) -> Result<CursorParseResult, ImportError> {
    let scan = scan_cursor_sessions(root)?;
    let files_total = scan.files.len();
    let mut warnings: Vec<String> = scan.warnings;
    let mut state_raws: Vec<StateDbRaw> = Vec::new();
    let mut transcripts: Vec<CursorTranscript> = Vec::new();

    for candidate in &scan.candidates {
        match candidate.kind {
            CursorStoreKind::Legacy | CursorStoreKind::Acp => {
                match parse_cursor_chat_store_candidate(candidate) {
                    Ok(transcript) => {
                        warnings.extend(transcript.warnings.iter().cloned());
                        transcripts.push(transcript);
                    }
                    Err(err) => warnings.push(format!(
                        "skipped cursor store {}: {err}",
                        candidate.path.display()
                    )),
                }
            }
            CursorStoreKind::StateDb | CursorStoreKind::ChatData => {
                match read_state_db(candidate) {
                    Ok(raw) => {
                        warnings.extend(raw.warnings.iter().cloned());
                        state_raws.push(raw);
                    }
                    Err(err) => warnings.push(format!(
                        "skipped cursor state database {}: {err}",
                        candidate.path.display()
                    )),
                }
            }
            CursorStoreKind::Unknown => {}
        }
    }

    let mut enrichment: HashMap<String, ComposerEnrichment> = HashMap::new();
    for raw in &state_raws {
        merge_composer_enrichment(raw, &mut enrichment);
    }
    for raw in &state_raws {
        let (sessions, state_warnings) = build_state_sessions(raw, &enrichment);
        warnings.extend(state_warnings);
        for transcript in sessions {
            warnings.extend(transcript.warnings.iter().cloned());
            transcripts.push(transcript);
        }
    }

    let mut sessions = dedupe_cursor_transcripts(transcripts, &mut warnings);
    sessions.sort_by(|a, b| {
        a.session_id
            .cmp(&b.session_id)
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(CursorParseResult {
        files_total,
        sessions,
        warnings,
    })
}

/// Synchronous facade for the CLI. Builds a private multi-thread Tokio
/// runtime. Calling it from inside an existing Tokio runtime returns
/// `ImportError::Runtime`; use [`import_cursor_sessions_async`] there.
pub fn import_cursor_sessions(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return Err(ImportError::Runtime(
            "import_cursor_sessions cannot be called inside a tokio runtime; use import_cursor_sessions_async"
                .to_string(),
        ));
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ImportError::Runtime(err.to_string()))?;
    runtime.block_on(import_cursor_sessions_async(root, mysql_url, dry_run))
}

/// Async entry point. When `dry_run` is true the stores are only scanned and
/// parsed; MySQL is not contacted and nothing is written.
pub async fn import_cursor_sessions_async(
    root: &Path,
    mysql_url: &str,
    dry_run: bool,
) -> Result<ImportReport, ImportError> {
    let start = Instant::now();
    let parsed = parse_cursor_transcripts(root)?;
    let transcripts = parsed.sessions;
    let warnings = parsed.warnings;
    let files_total = Some(parsed.files_total);
    let total_messages: u64 = transcripts.iter().map(|t| t.messages.len() as u64).sum();

    if dry_run {
        let mut report = ImportReport {
            sessions_total: transcripts.len() as u64,
            messages_total: total_messages,
            warnings,
            files_total,
            dry_run: true,
            ..Default::default()
        };
        report.duration_ms = start.elapsed().as_millis() as u64;
        return Ok(report);
    }

    let store = Store::connect_and_migrate(mysql_url).await?;
    let mut report = ImportReport {
        sessions_total: transcripts.len() as u64,
        messages_total: total_messages,
        warnings,
        files_total,
        dry_run: false,
        ..Default::default()
    };

    for transcript in &transcripts {
        let session_id = transcript.session_id.clone();
        if session_id.is_empty() || session_id.chars().count() > MAX_ID {
            report.warnings.push(format!(
                "skipped cursor session {} with invalid or oversized session id ({} chars)",
                transcript.path.display(),
                session_id.chars().count()
            ));
            continue;
        }
        let agent = fit_optional(
            Some(CURSOR_AGENT.to_string()),
            MAX_AGENT,
            "agent",
            &session_id,
            &mut report.warnings,
        );
        let model = fit_optional(
            transcript.model.clone(),
            MAX_MODEL,
            "model",
            &session_id,
            &mut report.warnings,
        );
        let cwd = fit_optional(
            transcript.cwd.clone(),
            MAX_CWD,
            "cwd",
            &session_id,
            &mut report.warnings,
        );
        let title = fit_optional(
            transcript.title.clone(),
            MAX_TITLE,
            "title",
            &session_id,
            &mut report.warnings,
        );
        let created_at = transcript.created_at;
        let updated_at = if transcript.updated_at > 0 {
            transcript.updated_at
        } else {
            created_at
        };
        let metadata = Some(transcript.metadata.clone());
        let fields = ImportedSessionFields {
            id: session_id.clone(),
            namespace: "default".to_string(),
            machine_id: None,
            tag: None,
            agent,
            model,
            cwd,
            metadata,
            title,
            created_at,
            updated_at,
        };
        let created_this_run = ensure_imported_session(&store, &fields).await?;
        if created_this_run {
            report.sessions_created += 1;
        } else {
            report.sessions_existing += 1;
        }

        for message in &transcript.messages {
            store
                .insert_message(NewMessage {
                    id: message.id.clone(),
                    session_id: session_id.clone(),
                    seq: message.seq,
                    local_id: message.local_id.clone(),
                    role: Some(message.role.clone()),
                    content: message.content.clone(),
                    created_at: message.created_at,
                })
                .await?;
            report.messages_imported += 1;
        }

        if !transcript.events.is_empty() {
            let outcomes = store
                .append_events(&session_id, transcript.events.clone())
                .await?;
            record_event_outcomes(&mut report, outcomes);
        }

        if created_this_run {
            restore_imported_session_updated_at(&store, &session_id, updated_at).await?;
        }
    }

    report.duration_ms = start.elapsed().as_millis() as u64;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    const T0: i64 = 1_752_963_660_000;
    const SESSION_A: &str = "11111111-1111-4111-8111-111111111111";
    const SESSION_B: &str = "22222222-2222-4222-8222-222222222222";

    static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempRoot {
        path: PathBuf,
    }

    impl TempRoot {
        fn new(tag: &str) -> Self {
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|dur| dur.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "berry-importer-cursor-unit-{tag}-{}-{:x}-{:x}",
                std::process::id(),
                nanos,
                ROOT_COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).expect("create temp root");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn write(&self, relative: &str, content: &str) -> PathBuf {
            let full = self.path.join(relative);
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent).expect("create fixture dirs");
            }
            std::fs::write(&full, content).expect("write fixture");
            full
        }

        fn touch(&self, relative: &str) -> PathBuf {
            let full = self.path.join(relative);
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent).expect("create fixture dirs");
            }
            std::fs::write(&full, b"").expect("touch fixture");
            full
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn proto_varint(mut value: u64) -> Vec<u8> {
        let mut out = Vec::new();
        loop {
            let mut byte = (value & 0x7f) as u8;
            value >>= 7;
            if value != 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if value == 0 {
                break;
            }
        }
        out
    }

    fn proto_tag(field: u32, wire: u8) -> Vec<u8> {
        proto_varint(((field as u64) << 3) | wire as u64)
    }

    fn proto_bytes_field(field: u32, bytes: &[u8]) -> Vec<u8> {
        let mut out = proto_tag(field, 2);
        out.extend(proto_varint(bytes.len() as u64));
        out.extend_from_slice(bytes);
        out
    }

    fn proto_varint_field(field: u32, value: u64) -> Vec<u8> {
        let mut out = proto_tag(field, 0);
        out.extend(proto_varint(value));
        out
    }

    fn json_bytes(value: &Value) -> Vec<u8> {
        serde_json::to_vec(value).expect("serialize fixture json")
    }

    fn write_legacy_store(
        db_path: &Path,
        meta_key: &str,
        meta_value: &str,
        blobs: &[(String, Vec<u8>)],
    ) {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).expect("create store dirs");
        }
        let conn = Connection::open(db_path).expect("open fixture store");
        conn.execute_batch(
            "CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);\n\
             CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);",
        )
        .expect("create chat store schema");
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![meta_key, meta_value],
        )
        .expect("insert meta row");
        for (id, data) in blobs {
            conn.execute(
                "INSERT INTO blobs (id, data) VALUES (?1, ?2)",
                rusqlite::params![id, rusqlite::types::Value::Blob(data.clone())],
            )
            .expect("insert blob row");
        }
    }

    fn write_state_db(db_path: &Path, kv: &[(String, Vec<u8>)], items: &[(String, Vec<u8>)]) {
        if let Some(parent) = db_path.parent() {
            std::fs::create_dir_all(parent).expect("create state db dirs");
        }
        let conn = Connection::open(db_path).expect("open fixture state db");
        conn.execute_batch(
            "CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);\n\
             CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);",
        )
        .expect("create state db schema");
        for (key, data) in kv {
            conn.execute(
                "INSERT INTO cursorDiskKV (key, value) VALUES (?1, ?2)",
                rusqlite::params![key, rusqlite::types::Value::Blob(data.clone())],
            )
            .expect("insert cursorDiskKV row");
        }
        for (key, data) in items {
            conn.execute(
                "INSERT INTO ItemTable (key, value) VALUES (?1, ?2)",
                rusqlite::params![key, rusqlite::types::Value::Blob(data.clone())],
            )
            .expect("insert ItemTable row");
        }
    }

    fn expected_event_id(session_id: &str, item: &str, event_type: &str) -> String {
        derive_event_id(&EventIdInput {
            session_id,
            agent: None,
            native_session_id: None,
            native_turn_id: None,
            native_item_id: Some(item),
            event_type,
            revision: None,
        })
    }

    fn legacy_blobs_a() -> Vec<(String, Vec<u8>)> {
        let mut root = Vec::new();
        for id in [
            "p-system",
            "p-context",
            "p-user-1",
            "p-asst-1",
            "p-tool-1",
            "p-asst-2",
            "p-tool-2",
            "p-asst-3",
            "p-bad-json",
            "p-missing",
        ] {
            root.extend(proto_bytes_field(1, id.as_bytes()));
        }
        root.extend(proto_bytes_field(8, b"turn-1"));
        root.extend(proto_bytes_field(9, b"/work/legacy-root"));
        root.extend(proto_varint_field(26, T0 as u64));

        let mut turn = Vec::new();
        for step in [
            "step-user-1",
            "step-assistant-1",
            "step-tool-read",
            "step-assistant-2",
            "step-tool-term",
            "step-assistant-3",
        ] {
            turn.extend(proto_bytes_field(4, step.as_bytes()));
        }

        let mut step_tool_read = proto_bytes_field(57, b"call-read-1");
        step_tool_read.extend(proto_varint_field(59, (T0 + 2000) as u64));
        step_tool_read.extend(proto_varint_field(60, (T0 + 3000) as u64));

        let mut step_tool_term = proto_bytes_field(57, b"call-term-1");
        step_tool_term.extend(proto_varint_field(59, (T0 + 4000) as u64));
        step_tool_term.extend(proto_varint_field(60, (T0 + 5000) as u64));

        vec![
            ("root-a".to_string(), root),
            ("turn-1".to_string(), turn),
            (
                "step-user-1".to_string(),
                proto_varint_field(25, (T0 + 1000) as u64),
            ),
            (
                "step-assistant-1".to_string(),
                proto_varint_field(2, (T0 + 2000) as u64),
            ),
            ("step-tool-read".to_string(), step_tool_read),
            (
                "step-assistant-2".to_string(),
                proto_varint_field(2, (T0 + 4000) as u64),
            ),
            ("step-tool-term".to_string(), step_tool_term),
            (
                "step-assistant-3".to_string(),
                proto_varint_field(2, (T0 + 6000) as u64),
            ),
            (
                "p-system".to_string(),
                json_bytes(&json!({"role": "system", "content": "You are Cursor."})),
            ),
            (
                "p-context".to_string(),
                json_bytes(&json!({
                    "role": "user",
                    "content": "<user_info>workspace metadata</user_info>"
                })),
            ),
            (
                "p-user-1".to_string(),
                json_bytes(&json!({
                    "id": "msg-u1",
                    "role": "user",
                    "content": [{"type": "text", "text": "<user_query>Read the file</user_query>"}]
                })),
            ),
            (
                "p-asst-1".to_string(),
                json_bytes(&json!({
                    "id": "msg-a1",
                    "role": "assistant",
                    "content": [
                        {"type": "thinking", "thinking": "checking the file"},
                        {"type": "text", "text": "Let me read it."},
                        {"type": "tool-call", "toolCallId": "call-read-1",
                         "toolName": "ReadFile", "args": {"path": "/work/legacy/a.txt"}}
                    ]
                })),
            ),
            (
                "p-tool-1".to_string(),
                json_bytes(&json!({
                    "role": "tool",
                    "content": [{
                        "toolCallId": "call-read-1",
                        "toolName": "ReadFile",
                        "result": "file body",
                        "providerOptions": {"cursor": {"highLevelToolCallResult": {
                            "output": {"success": {"file": {}}}
                        }}}
                    }]
                })),
            ),
            (
                "p-asst-2".to_string(),
                json_bytes(&json!({
                    "id": "msg-a2",
                    "role": "assistant",
                    "content": [{
                        "type": "tool-call", "toolCallId": "call-term-1",
                        "toolName": "run_terminal_cmd", "args": {"command": "false"}
                    }]
                })),
            ),
            (
                "p-tool-2".to_string(),
                json_bytes(&json!({
                    "role": "tool",
                    "content": [{
                        "toolCallId": "call-term-1",
                        "toolName": "run_terminal_cmd",
                        "result": "command failed",
                        "providerOptions": {"cursor": {"highLevelToolCallResult": {
                            "output": {"failure": {"error": "exit code 1"}}
                        }}}
                    }]
                })),
            ),
            (
                "p-asst-3".to_string(),
                json_bytes(&json!({
                    "id": "msg-a3",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "All done"}]
                })),
            ),
            ("p-bad-json".to_string(), b"{not json".to_vec()),
        ]
    }

    fn write_legacy_fixtures(root: &TempRoot) -> (PathBuf, PathBuf) {
        let wsh = workspace_hash_from_path("/work/legacy");
        let store_a = root
            .path()
            .join("chats")
            .join(&wsh)
            .join(SESSION_A)
            .join("store.db");
        let meta_json = json!({
            "agentId": "agent-legacy-1",
            "latestRootBlobId": "root-a",
            "name": "Legacy audit",
            "mode": "agent",
            "createdAt": T0,
            "lastUsedModel": "claude-sonnet-4-5"
        })
        .to_string();
        let hex_meta = hex::encode(meta_json.as_bytes());
        write_legacy_store(&store_a, "record", &hex_meta, &legacy_blobs_a());
        root.write(
            &format!("chats/{wsh}/{SESSION_A}/meta.json"),
            &json!({
                "schemaVersion": 1,
                "cwd": "/work/legacy",
                "createdAtMs": T0,
                "updatedAtMs": T0 + 10_000
            })
            .to_string(),
        );

        let store_b = root
            .path()
            .join("acp-sessions")
            .join(SESSION_B)
            .join("store.db");
        let mut root_b = Vec::new();
        root_b.extend(proto_bytes_field(1, b"pb-user"));
        root_b.extend(proto_bytes_field(1, b"pb-asst"));
        root_b.extend(proto_varint_field(26, (T0 + 20_000) as u64));
        let blobs_b = vec![
            ("root-b".to_string(), root_b),
            (
                "pb-user".to_string(),
                json_bytes(&json!({
                    "id": "msg-bu1",
                    "role": "user",
                    "content": [{"type": "text", "text": "<user_query>ACP question</user_query>"}]
                })),
            ),
            (
                "pb-asst".to_string(),
                json_bytes(&json!({
                    "id": "msg-ba1",
                    "role": "assistant",
                    "content": [{"type": "text", "text": "ACP answer"}]
                })),
            ),
        ];
        let meta_b = json!({
            "agentId": "agent-acp",
            "latestRootBlobId": "root-b",
            "name": "Meta name B",
            "createdAt": T0 + 20_000,
            "lastUsedModel": "gpt-5.3-codex"
        })
        .to_string();
        write_legacy_store(&store_b, "0", &meta_b, &blobs_b);
        root.write(
            &format!("acp-sessions/{SESSION_B}/meta.json"),
            &json!({
                "schemaVersion": 1,
                "cwd": "/work/acp",
                "title": "ACP sidebar title",
                "createdAtMs": T0 + 20_000,
                "updatedAtMs": T0 + 23_000
            })
            .to_string(),
        );
        (store_a, store_b)
    }

    #[test]
    fn maps_cursor_tool_names_to_unified_kinds() {
        assert_eq!(map_tool_name("read_file"), ToolKind::Read);
        assert_eq!(map_tool_name("ReadFile"), ToolKind::Read);
        assert_eq!(map_tool_name("Read"), ToolKind::Read);
        assert_eq!(map_tool_name("edit_file"), ToolKind::Edit);
        assert_eq!(map_tool_name("reapply"), ToolKind::Edit);
        assert_eq!(map_tool_name("StrReplace"), ToolKind::Edit);
        assert_eq!(map_tool_name("ApplyPatch"), ToolKind::Edit);
        assert_eq!(map_tool_name("run_terminal_cmd"), ToolKind::Execute);
        assert_eq!(map_tool_name("Shell"), ToolKind::Execute);
        assert_eq!(map_tool_name("grep_search"), ToolKind::Search);
        assert_eq!(map_tool_name("codebase_search"), ToolKind::Search);
        assert_eq!(map_tool_name("file_search"), ToolKind::Search);
        assert_eq!(map_tool_name("web_search"), ToolKind::Fetch);
        assert_eq!(map_tool_name("web_fetch"), ToolKind::Fetch);
        assert_eq!(map_tool_name("Subagent"), ToolKind::Subagent);
        assert_eq!(map_tool_name("update_todos"), ToolKind::Other);
        assert_eq!(map_tool_name(""), ToolKind::Other);
    }

    #[test]
    fn decodes_meta_values_md5_hashes_and_normalizes_timestamps() {
        let raw = r#"{"name":"raw","latestRootBlobId":"r1"}"#;
        let decoded = decode_meta_value(raw).expect("raw json meta");
        assert_eq!(decoded.get("name").and_then(Value::as_str), Some("raw"));
        let hexed = hex::encode(raw.as_bytes());
        let decoded = decode_meta_value(&hexed).expect("hex json meta");
        assert_eq!(
            decoded.get("latestRootBlobId").and_then(Value::as_str),
            Some("r1")
        );
        assert!(decode_meta_value("not json").is_none());
        assert!(decode_meta_value("zz").is_none());

        assert_eq!(
            workspace_hash_from_path("/work/alpha"),
            "fad3acf81dda8f0f13f3c9dcfff31bf8"
        );
        assert_eq!(md5_hex(b""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex(b"abc"), "900150983cd24fb0d6963f7d28e17f72");

        assert_eq!(parse_cursor_timestamp(&json!(1_752_963_660)), Some(T0));
        assert_eq!(parse_cursor_timestamp(&json!(T0)), Some(T0));
        assert_eq!(
            parse_cursor_timestamp(&json!(1_752_963_660.5)),
            Some(T0 + 500)
        );
        assert_eq!(
            parse_cursor_timestamp(&json!("2025-07-19T22:21:00.000Z")),
            Some(T0)
        );
        assert_eq!(
            parse_cursor_timestamp(&json!("2025-07-20T00:21:00+02:00")),
            Some(T0)
        );
        assert_eq!(parse_cursor_timestamp(&json!("1752963660")), Some(T0));
        assert_eq!(parse_cursor_timestamp(&json!(0)), None);
        assert_eq!(
            uri_to_path("file:///work/a%20b"),
            Some("/work/a b".to_string())
        );
        assert_eq!(uri_to_path("/work/x"), Some("/work/x".to_string()));
    }

    #[test]
    fn parses_legacy_and_acp_chat_stores_into_messages_and_replay_events() {
        let root = TempRoot::new("legacy");
        let (store_a, _store_b) = write_legacy_fixtures(&root);
        let parsed = parse_cursor_transcripts(root.path()).expect("parse cursor root");

        assert_eq!(parsed.files_total, 2);
        assert_eq!(parsed.sessions.len(), 2);
        let global_warnings = parsed.warnings.join("\n");
        assert!(
            global_warnings.contains("2 blob(s) were missing or failed to decode"),
            "warnings: {global_warnings}"
        );
        assert!(
            global_warnings.contains("ignored 1 prompt message(s) with an unsupported role"),
            "warnings: {global_warnings}"
        );
        assert!(
            global_warnings.contains("skipped 1 user context item(s)"),
            "warnings: {global_warnings}"
        );

        let a = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == SESSION_A)
            .expect("legacy session A");
        assert_eq!(a.raw_session_id, SESSION_A);
        assert_eq!(a.kind, CursorStoreKind::Legacy);
        assert_eq!(a.cwd.as_deref(), Some("/work/legacy"));
        assert_eq!(a.title.as_deref(), Some("Legacy audit"));
        assert_eq!(a.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(a.created_at, T0);
        assert_eq!(a.updated_at, T0 + 10_000);
        assert_eq!(a.path, store_a);
        assert_eq!(a.metadata["flavor"], json!("cursor"));
        assert_eq!(a.metadata["source"], json!(CURSOR_BACKEND));
        assert_eq!(a.metadata["store"], json!("legacy"));
        assert_eq!(a.metadata["cursorSessionId"], json!(SESSION_A));
        assert_eq!(
            a.metadata["workspaceHash"],
            json!(workspace_hash_from_path("/work/legacy"))
        );
        assert_eq!(a.metadata["file"], json!(store_a.display().to_string()));

        assert_eq!(a.stats.prompt_messages, 8);
        assert_eq!(a.stats.bad_blobs, 2);
        assert_eq!(a.stats.ignored_prompt_messages, 1);
        assert_eq!(a.stats.context_items, 1);
        assert_eq!(a.stats.user_messages, 1);
        assert_eq!(a.stats.assistant_messages, 2);
        assert_eq!(a.stats.thinking_events, 1);
        assert_eq!(a.stats.tool_starts, 2);
        assert_eq!(a.stats.tool_completions, 1);
        assert_eq!(a.stats.tool_failures, 1);

        assert_eq!(a.messages.len(), 3);
        assert_eq!(
            a.messages.iter().map(|m| m.seq).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(a.messages[0].id, make_message_id(SESSION_A, "msg-u1"));
        assert_eq!(a.messages[0].role, "user");
        assert_eq!(
            a.messages[0].content,
            json!({"type": "text", "text": "Read the file"})
        );
        assert_eq!(
            a.messages[0].local_id.as_deref(),
            Some(format!("cursor:{SESSION_A}:msg-u1").as_str())
        );
        assert_eq!(a.messages[0].created_at, T0 + 1000);

        assert_eq!(a.messages[1].id, make_message_id(SESSION_A, "msg-a1"));
        assert_eq!(a.messages[1].role, "assistant");
        assert_eq!(
            a.messages[1].content,
            json!({"type": "text", "text": "Let me read it."})
        );
        assert_eq!(a.messages[1].created_at, T0 + 2000);

        assert_eq!(a.messages[2].id, make_message_id(SESSION_A, "msg-a3"));
        assert_eq!(a.messages[2].role, "assistant");
        assert_eq!(
            a.messages[2].content,
            json!({"type": "text", "text": "All done"})
        );
        assert_eq!(a.messages[2].created_at, T0 + 6000);

        assert_eq!(a.events.len(), 7);
        let types: Vec<&str> = a.events.iter().map(|event| event.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "message.settled",
                "thinking.settled",
                "tool.started",
                "tool.completed",
                "tool.started",
                "tool.failed",
                "message.settled",
            ]
        );
        assert_eq!(
            a.events
                .iter()
                .map(|event| event.timestamp)
                .collect::<Vec<_>>(),
            vec![
                T0 + 2000,
                T0 + 2000,
                T0 + 2000,
                T0 + 3000,
                T0 + 4000,
                T0 + 5000,
                T0 + 6000
            ]
        );
        for event in &a.events {
            assert_eq!(event.origin, Some(Origin::Replay));
            assert_eq!(event.channel, Channel::Transcript);
            assert_eq!(event.source.kind, SourceKind::Agent);
            assert_eq!(event.source.agent.as_deref(), Some(CURSOR_AGENT));
            assert_eq!(event.source.backend.as_deref(), Some(CURSOR_BACKEND));
            assert_eq!(event.turn_id, None);
        }
        assert_eq!(
            a.events[0].event_id,
            expected_event_id(SESSION_A, "msg-a1", "message.settled")
        );
        match &a.events[0].payload {
            BerryEventPayload::MessageSettled {
                stream,
                item_id,
                final_text,
                supersedes_stream_id,
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-msg-a1");
                assert_eq!(stream.kind, berry_protocol::StreamKind::Text);
                assert_eq!(item_id.as_deref(), Some("msg-a1"));
                assert_eq!(final_text, "Let me read it.");
                assert!(supersedes_stream_id.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            a.events[1].event_id,
            expected_event_id(SESSION_A, "msg-a1", "thinking.settled")
        );
        match &a.events[1].payload {
            BerryEventPayload::ThinkingSettled {
                stream,
                item_id,
                final_text,
                ..
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-msg-a1-thinking");
                assert_eq!(stream.kind, berry_protocol::StreamKind::Reasoning);
                assert_eq!(item_id.as_deref(), Some("msg-a1"));
                assert_eq!(final_text, "checking the file");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            a.events[2].event_id,
            expected_event_id(SESSION_A, "call-read-1", "tool.started")
        );
        assert_eq!(a.events[2].correlation_id.as_deref(), Some("call-read-1"));
        match &a.events[2].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-read-1");
                assert_eq!(tool.name.as_deref(), Some("ReadFile"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"path": "/work/legacy/a.txt"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            a.events[3].event_id,
            expected_event_id(SESSION_A, "call-read-1", "tool.completed")
        );
        match &a.events[3].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-read-1");
                assert_eq!(tool.name.as_deref(), Some("ReadFile"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(json!("file body")));
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            a.events[4].event_id,
            expected_event_id(SESSION_A, "call-term-1", "tool.started")
        );
        match &a.events[4].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-term-1");
                assert_eq!(tool.name.as_deref(), Some("run_terminal_cmd"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.input, Some(json!({"command": "false"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            a.events[5].event_id,
            expected_event_id(SESSION_A, "call-term-1", "tool.failed")
        );
        match &a.events[5].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "call-term-1");
                assert_eq!(tool.name.as_deref(), Some("run_terminal_cmd"));
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.output, Some(json!("command failed")));
                assert_eq!(tool.error.as_deref(), Some("exit code 1"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            a.events[6].event_id,
            expected_event_id(SESSION_A, "msg-a3", "message.settled")
        );
        match &a.events[6].payload {
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-msg-a3");
                assert_eq!(final_text, "All done");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        let b = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == SESSION_B)
            .expect("acp session B");
        assert_eq!(b.kind, CursorStoreKind::Acp);
        assert_eq!(b.cwd.as_deref(), Some("/work/acp"));
        assert_eq!(b.title.as_deref(), Some("ACP sidebar title"));
        assert_eq!(b.model.as_deref(), Some("gpt-5.3-codex"));
        assert_eq!(b.created_at, T0 + 20_000);
        assert_eq!(b.updated_at, T0 + 23_000);
        assert_eq!(b.metadata["store"], json!("acp"));
        assert!(b.metadata.get("workspaceHash").is_none());
        assert_eq!(b.messages.len(), 2);
        assert_eq!(b.events.len(), 1);
        assert_eq!(b.events[0].event_type(), "message.settled");
        assert_eq!(b.events[0].timestamp, T0 + 20_000);
        assert_eq!(
            b.events[0].event_id,
            expected_event_id(SESSION_B, "msg-ba1", "message.settled")
        );
        match &b.events[0].payload {
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-msg-ba1");
                assert_eq!(final_text, "ACP answer");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            b.messages[0].content,
            json!({"type": "text", "text": "ACP question"})
        );
        assert_eq!(
            b.messages[1].content,
            json!({"type": "text", "text": "ACP answer"})
        );

        // Deterministic: ids and event ids are stable across runs.
        let again = parse_cursor_transcripts(root.path()).expect("parse again");
        assert_eq!(
            parsed
                .sessions
                .iter()
                .map(|s| s.messages.iter().map(|m| m.id.clone()).collect::<Vec<_>>())
                .collect::<Vec<_>>(),
            again
                .sessions
                .iter()
                .map(|s| s.messages.iter().map(|m| m.id.clone()).collect::<Vec<_>>())
                .collect::<Vec<_>>()
        );
    }

    fn write_state_fixtures(root: &TempRoot) -> PathBuf {
        let global_db = root.path().join("globalStorage").join("state.vscdb");
        let mut kv: Vec<(String, Vec<u8>)> = Vec::new();

        let alpha_composer = json!({
            "composerId": "composer-alpha",
            "name": "Desktop composer",
            "createdAt": T0,
            "lastUpdatedAt": T0 + 8000,
            "modelConfig": {"modelName": "claude-sonnet-4-5"},
            "workspaceIdentifier": {"uri": {"fsPath": "/work/desktop"}}
        });
        kv.push((
            "composerData:composer-alpha".to_string(),
            json_bytes(&alpha_composer),
        ));

        let mut bubbles: Vec<(&str, Value)> = vec![
            (
                "b1",
                json!({"type": 1, "text": "hello desktop", "createdAt": T0 + 1000}),
            ),
            (
                "b2",
                json!({
                    "type": 2,
                    "text": "Reading the file",
                    "thinking": "desktop thinking",
                    "toolFormerData": {
                        "name": "read_file",
                        "params": "{\"path\":\"/work/desktop/x.ts\"}",
                        "result": "{\"contents\":\"x\"}",
                        "status": "completed",
                        "toolCallId": "call-read-1"
                    },
                    "createdAt": T0 + 2000
                }),
            ),
            (
                "b3",
                json!({
                    "type": 2,
                    "toolFormerData": "{\"name\":\"reapply\",\"params\":\"{\\\"file\\\":\\\"x.ts\\\"}\",\"status\":\"error\",\"error\":\"permission denied\",\"toolCallId\":\"call-edit-1\"}",
                    "createdAt": T0 + 3000
                }),
            ),
            (
                "b4",
                json!({
                    "type": 2,
                    "toolFormerData": {
                        "name": "run_terminal_cmd",
                        "params": "{\"command\":\"ls\"}",
                        "result": "a.txt",
                        "status": "completed",
                        "toolCallId": "call-term-1"
                    },
                    "createdAt": T0 + 4000
                }),
            ),
            (
                "b5",
                json!({
                    "type": 2,
                    "text": "Searching",
                    "toolFormerData": {
                        "name": "grep_search",
                        "params": "{\"pattern\":\"TODO\"}",
                        "result": "x.ts:1",
                        "status": "completed",
                        "toolCallId": "call-search-1"
                    },
                    "createdAt": T0 + 5000
                }),
            ),
            (
                "b6",
                json!({
                    "type": 2,
                    "toolFormerData": {
                        "name": "web_search",
                        "params": "{\"q\":\"rust\"}",
                        "result": "docs",
                        "status": "completed",
                        "toolCallId": "call-fetch-1"
                    },
                    "createdAt": T0 + 5500
                }),
            ),
            (
                "b7",
                json!({
                    "type": 2,
                    "text": "Mystery",
                    "toolFormerData": {
                        "name": "update_todos",
                        "params": "{}",
                        "result": "ok",
                        "status": "completed",
                        "toolCallId": "call-other-1"
                    },
                    "createdAt": T0 + 6000
                }),
            ),
            (
                "b8",
                json!({
                    "type": 2,
                    "text": "Done",
                    "codeBlocks": [{"code": "x"}],
                    "createdAt": T0 + 8000
                }),
            ),
            (
                "b9",
                json!({"type": 2, "error": "Request failed", "createdAt": T0 + 8500}),
            ),
            ("b11", json!({"type": 3, "createdAt": T0 + 8600})),
        ];
        for (bubble_id, bubble) in bubbles.drain(..) {
            kv.push((
                format!("bubbleId:composer-alpha:{bubble_id}"),
                json_bytes(&bubble),
            ));
        }
        kv.push((
            "bubbleId:composer-alpha:b10".to_string(),
            b"{not json".to_vec(),
        ));

        // composer-beta: conversationState root bytes + agentKv blobs.
        let mut root_beta = Vec::new();
        root_beta.extend(proto_bytes_field(1, b"aa02"));
        root_beta.extend(proto_bytes_field(1, b"aa03"));
        root_beta.extend(proto_varint_field(26, (T0 + 10_000) as u64));
        let root_beta_hex = hex::encode(&root_beta);
        kv.push((
            "composerData:composer-beta".to_string(),
            json_bytes(&json!({
                "composerId": "composer-beta",
                "createdAt": T0 + 10_000,
                "lastUpdatedAt": T0 + 12_000,
                "modelConfig": {"modelName": "gpt-5.5"},
                "workspaceIdentifier": {"uri": {"fsPath": "file:///work/beta%20space"}},
                "conversationState": root_beta_hex
            })),
        ));
        kv.push(("agentKv:blob:aa01".to_string(), root_beta));
        kv.push((
            "agentKv:blob:aa02".to_string(),
            json_bytes(&json!({
                "role": "user",
                "content": [{"type": "text", "text": "<user_query>Beta blob question</user_query>"}]
            })),
        ));
        kv.push((
            "agentKv:blob:aa03".to_string(),
            json_bytes(&json!({
                "id": "msg-beta-1",
                "role": "assistant",
                "content": [{"type": "text", "text": "Beta blob answer"}]
            })),
        ));

        // composer-gamma: metadata lives in workspaceStorage composer.composerData.
        kv.push((
            "composerData:composer-gamma".to_string(),
            json_bytes(&json!({"composerId": "composer-gamma"})),
        ));
        kv.push((
            "bubbleId:composer-gamma:g1".to_string(),
            json_bytes(&json!({"type": 1, "text": "gamma hi", "createdAt": T0 + 30_000})),
        ));
        kv.push((
            "bubbleId:composer-gamma:g2".to_string(),
            json_bytes(&json!({"type": 2, "text": "gamma reply", "createdAt": T0 + 31_000})),
        ));

        let chatdata = json!({
            "tabs": [{
                "tabId": "chat-tab-1",
                "title": "Chat tab",
                "chatHistory": [
                    {"id": "chat-m1", "role": "user", "message": "hi chat", "timestamp": T0 + 20_000},
                    {"id": "chat-m2", "role": "assistant", "message": "hello chat", "timestamp": T0 + 21_000}
                ]
            }]
        });
        let items = vec![(
            "workbench.panel.aichat.view.aichat.chatdata".to_string(),
            json_bytes(&chatdata),
        )];
        write_state_db(&global_db, &kv, &items);

        let ws_dir = root.path().join("workspaceStorage").join("ws-hash");
        write_state_db(
            &ws_dir.join("state.vscdb"),
            &[],
            &[(
                "composer.composerData".to_string(),
                json_bytes(&json!({
                    "allComposers": [{
                        "composerId": "composer-gamma",
                        "name": "Gamma from workspace",
                        "createdAt": T0 + 30_000,
                        "lastUpdatedAt": T0 + 31_000,
                        "model": "composer-2.5"
                    }]
                })),
            )],
        );
        std::fs::write(
            ws_dir.join("workspace.json"),
            json!({"folder": "file:///work/gamma-workspace"}).to_string(),
        )
        .expect("write workspace.json");
        global_db
    }

    #[test]
    fn parses_state_vscdb_composers_bubbles_agentkv_blobs_and_chatdata() {
        let root = TempRoot::new("state");
        let global_db = write_state_fixtures(&root);
        let parsed = parse_cursor_transcripts(root.path()).expect("parse state root");

        assert_eq!(parsed.files_total, 2);
        assert_eq!(parsed.sessions.len(), 4);
        let global_warnings = parsed.warnings.join("\n");
        assert!(
            global_warnings.contains("skipped 1 malformed bubble row(s)"),
            "warnings: {global_warnings}"
        );
        assert!(
            global_warnings.contains("ignored 1 bubble(s) with an unsupported or missing type"),
            "warnings: {global_warnings}"
        );
        assert!(
            global_warnings.contains("ignored code blocks on 1 bubble(s)"),
            "warnings: {global_warnings}"
        );
        assert!(
            global_warnings.contains("ignored 1 error bubble(s)"),
            "warnings: {global_warnings}"
        );

        let alpha = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == "composer-alpha")
            .expect("alpha composer");
        assert_eq!(alpha.kind, CursorStoreKind::StateDb);
        assert_eq!(alpha.title.as_deref(), Some("Desktop composer"));
        assert_eq!(alpha.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(alpha.cwd.as_deref(), Some("/work/desktop"));
        assert_eq!(alpha.created_at, T0);
        assert_eq!(alpha.updated_at, T0 + 8000);
        assert_eq!(alpha.path, global_db);
        assert_eq!(alpha.metadata["store"], json!("state_vscdb"));
        assert_eq!(alpha.metadata["cursorSessionId"], json!("composer-alpha"));
        assert_eq!(alpha.stats.bubbles, 10);
        assert_eq!(alpha.stats.ignored_bubbles, 1);
        assert_eq!(alpha.stats.error_bubbles, 1);
        assert_eq!(alpha.stats.code_blocks_ignored, 1);
        assert_eq!(alpha.stats.user_messages, 1);
        assert_eq!(alpha.stats.assistant_messages, 4);
        assert_eq!(alpha.stats.thinking_events, 1);
        assert_eq!(alpha.stats.tool_starts, 6);
        assert_eq!(alpha.stats.tool_completions, 5);
        assert_eq!(alpha.stats.tool_failures, 1);

        assert_eq!(alpha.messages.len(), 5);
        let msg_texts: Vec<(&str, &str, i64)> = alpha
            .messages
            .iter()
            .map(|m| {
                (
                    m.role.as_str(),
                    m.content["text"].as_str().unwrap(),
                    m.created_at,
                )
            })
            .collect();
        assert_eq!(
            msg_texts,
            vec![
                ("user", "hello desktop", T0 + 1000),
                ("assistant", "Reading the file", T0 + 2000),
                ("assistant", "Searching", T0 + 5000),
                ("assistant", "Mystery", T0 + 6000),
                ("assistant", "Done", T0 + 8000),
            ]
        );
        assert_eq!(
            alpha.messages[0].local_id.as_deref(),
            Some("cursor:composer-alpha:b1")
        );
        assert_eq!(
            alpha.messages[0].id,
            make_message_id("composer-alpha", "b1")
        );

        assert_eq!(alpha.events.len(), 17);
        let types: Vec<&str> = alpha.events.iter().map(|e| e.event_type()).collect();
        assert_eq!(
            types,
            vec![
                "message.settled",
                "thinking.settled",
                "tool.started",
                "tool.completed",
                "tool.started",
                "tool.failed",
                "tool.started",
                "tool.completed",
                "message.settled",
                "tool.started",
                "tool.completed",
                "tool.started",
                "tool.completed",
                "message.settled",
                "tool.started",
                "tool.completed",
                "message.settled",
            ]
        );
        for event in &alpha.events {
            assert_eq!(event.origin, Some(Origin::Replay));
            assert_eq!(event.channel, Channel::Transcript);
            assert_eq!(event.source.kind, SourceKind::Agent);
            assert_eq!(event.source.agent.as_deref(), Some(CURSOR_AGENT));
            assert_eq!(event.source.backend.as_deref(), Some(CURSOR_BACKEND));
            assert_eq!(event.turn_id, None);
        }
        assert_eq!(
            alpha.events[0].event_id,
            expected_event_id("composer-alpha", "b2", "message.settled")
        );
        assert_eq!(alpha.events[0].timestamp, T0 + 2000);
        match &alpha.events[0].payload {
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-b2");
                assert_eq!(final_text, "Reading the file");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[1].payload {
            BerryEventPayload::ThinkingSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-b2-thinking");
                assert_eq!(final_text, "desktop thinking");
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            alpha.events[2].event_id,
            expected_event_id("composer-alpha", "call-read-1", "tool.started")
        );
        match &alpha.events[2].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-read-1");
                assert_eq!(tool.name.as_deref(), Some("read_file"));
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::InProgress);
                assert_eq!(tool.input, Some(json!({"path": "/work/desktop/x.ts"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[3].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-read-1");
                assert_eq!(tool.kind, ToolKind::Read);
                assert_eq!(tool.status, ToolStatus::Completed);
                assert_eq!(tool.output, Some(json!({"contents": "x"})));
                assert!(tool.error.is_none());
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[4].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-edit-1");
                assert_eq!(tool.name.as_deref(), Some("reapply"));
                assert_eq!(tool.kind, ToolKind::Edit);
                assert_eq!(tool.input, Some(json!({"file": "x.ts"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(
            alpha.events[5].event_id,
            expected_event_id("composer-alpha", "call-edit-1", "tool.failed")
        );
        match &alpha.events[5].payload {
            BerryEventPayload::ToolFailed { tool } => {
                assert_eq!(tool.call_id, "call-edit-1");
                assert_eq!(tool.kind, ToolKind::Edit);
                assert_eq!(tool.status, ToolStatus::Failed);
                assert_eq!(tool.error.as_deref(), Some("permission denied"));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[6].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-term-1");
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.input, Some(json!({"command": "ls"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[7].payload {
            BerryEventPayload::ToolCompleted { tool } => {
                assert_eq!(tool.call_id, "call-term-1");
                assert_eq!(tool.kind, ToolKind::Execute);
                assert_eq!(tool.output, Some(json!("a.txt")));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        assert_eq!(alpha.events[8].event_type(), "message.settled");
        match &alpha.events[9].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-search-1");
                assert_eq!(tool.kind, ToolKind::Search);
                assert_eq!(tool.input, Some(json!({"pattern": "TODO"})));
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[11].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-fetch-1");
                assert_eq!(tool.kind, ToolKind::Fetch);
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[14].payload {
            BerryEventPayload::ToolStarted { tool } => {
                assert_eq!(tool.call_id, "call-other-1");
                assert_eq!(tool.kind, ToolKind::Other);
            }
            other => panic!("unexpected payload: {other:?}"),
        }
        match &alpha.events[16].payload {
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-b8");
                assert_eq!(final_text, "Done");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // composer-beta: conversationState hex root + agentKv blobs.
        let beta = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == "composer-beta")
            .expect("beta composer");
        assert_eq!(beta.title.as_deref(), Some("Beta blob question"));
        assert_eq!(beta.model.as_deref(), Some("gpt-5.5"));
        assert_eq!(beta.cwd.as_deref(), Some("/work/beta space"));
        assert_eq!(beta.created_at, T0 + 10_000);
        assert_eq!(beta.updated_at, T0 + 12_000);
        assert_eq!(beta.metadata["store"], json!("state_vscdb"));
        assert_eq!(beta.messages.len(), 2);
        assert_eq!(
            beta.messages[0].content,
            json!({"type": "text", "text": "Beta blob question"})
        );
        assert_eq!(
            beta.messages[0].local_id.as_deref(),
            Some("cursor:composer-beta:aa02")
        );
        assert_eq!(
            beta.messages[1].id,
            make_message_id("composer-beta", "msg-beta-1")
        );
        assert_eq!(beta.events.len(), 1);
        assert_eq!(
            beta.events[0].event_id,
            expected_event_id("composer-beta", "msg-beta-1", "message.settled")
        );
        match &beta.events[0].payload {
            BerryEventPayload::MessageSettled {
                stream, final_text, ..
            } => {
                assert_eq!(stream.stream_id, "legacy-cursor-msg-beta-1");
                assert_eq!(final_text, "Beta blob answer");
            }
            other => panic!("unexpected payload: {other:?}"),
        }

        // composer-gamma: enriched from workspaceStorage composer.composerData.
        let gamma = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == "composer-gamma")
            .expect("gamma composer");
        assert_eq!(gamma.title.as_deref(), Some("Gamma from workspace"));
        assert_eq!(gamma.model.as_deref(), Some("composer-2.5"));
        assert_eq!(gamma.cwd.as_deref(), Some("/work/gamma-workspace"));
        assert_eq!(gamma.created_at, T0 + 30_000);
        assert_eq!(gamma.updated_at, T0 + 31_000);
        assert_eq!(gamma.messages.len(), 2);
        assert_eq!(gamma.events.len(), 1);
        assert_eq!(gamma.events[0].event_type(), "message.settled");

        // chatdata tab.
        let chat = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == "chat-tab-1")
            .expect("chatdata tab session");
        assert_eq!(chat.kind, CursorStoreKind::ChatData);
        assert_eq!(chat.title.as_deref(), Some("Chat tab"));
        assert_eq!(chat.metadata["store"], json!("chatdata"));
        assert_eq!(chat.messages.len(), 2);
        assert_eq!(
            chat.messages[0].content,
            json!({"type": "text", "text": "hi chat"})
        );
        assert_eq!(
            chat.messages[1].content,
            json!({"type": "text", "text": "hello chat"})
        );
        assert_eq!(chat.events.len(), 1);
        assert_eq!(
            chat.events[0].event_id,
            expected_event_id("chat-tab-1", "chat-m2", "message.settled")
        );
        assert_eq!(chat.events[0].timestamp, T0 + 21_000);
        assert_eq!(chat.created_at, T0 + 20_000);
        assert_eq!(chat.updated_at, T0 + 21_000);

        let total_messages: usize = parsed.sessions.iter().map(|s| s.messages.len()).sum();
        let total_events: usize = parsed.sessions.iter().map(|s| s.events.len()).sum();
        assert_eq!(total_messages, 11);
        assert_eq!(total_events, 20);
    }

    #[test]
    fn hashes_oversized_session_ids_to_cu_prefix_with_warning() {
        let root = TempRoot::new("longid");
        let long_id = "a".repeat(80);
        let wsh = workspace_hash_from_path("/work/long");
        let store = root
            .path()
            .join("chats")
            .join(&wsh)
            .join(&long_id)
            .join("store.db");
        let mut root_blob = Vec::new();
        root_blob.extend(proto_bytes_field(1, b"p1"));
        let blobs = vec![
            ("r".to_string(), root_blob),
            (
                "p1".to_string(),
                json_bytes(&json!({
                    "role": "user",
                    "content": [{"type": "text", "text": "hello long"}]
                })),
            ),
        ];
        let meta = json!({
            "latestRootBlobId": "r",
            "name": "Long id",
            "createdAt": T0
        })
        .to_string();
        write_legacy_store(&store, "0", &meta, &blobs);

        let parsed = parse_cursor_transcripts(root.path()).expect("parse long id");
        assert_eq!(parsed.sessions.len(), 1);
        let session = &parsed.sessions[0];
        assert_eq!(session.raw_session_id, long_id);
        assert!(session.session_id.starts_with("cu_"));
        assert_eq!(session.session_id.len(), 35);
        assert!(session.session_id.chars().count() <= MAX_ID);
        assert!(
            session
                .warnings
                .iter()
                .any(|w| w.contains("exceeded 64 chars") && w.contains("hashed")),
            "warnings: {:?}",
            session.warnings
        );
        assert_eq!(session.messages.len(), 1);
        assert_eq!(
            session.messages[0].local_id.as_deref(),
            Some(format!("cursor:{}:p1", session.session_id).as_str())
        );
    }

    #[test]
    fn scan_prefers_acp_skips_ambiguous_drawers_and_errors_on_empty_roots() {
        let root = TempRoot::new("scan");
        // Ambiguous: U1 in two workspace-hash drawers.
        root.touch("chats/wsh-a/U1/store.db");
        root.touch("chats/wsh-b/U1/store.db");
        // U2 in one drawer + ACP -> ACP wins.
        root.touch("chats/wsh-a/U2/store.db");
        root.touch("acp-sessions/U2/store.db");
        // U3 ACP only.
        root.touch("acp-sessions/U3/store.db");

        let scan = scan_cursor_sessions(root.path()).expect("scan");
        assert_eq!(scan.candidates.len(), 2);
        let ids: Vec<String> = scan
            .candidates
            .iter()
            .filter_map(|candidate| candidate.session_id_hint.clone())
            .collect();
        assert!(ids.contains(&"U2".to_string()));
        assert!(ids.contains(&"U3".to_string()));
        let warnings = scan.warnings.join("\n");
        assert!(
            warnings.contains("ambiguous legacy cursor store for session U1"),
            "warnings: {warnings}"
        );
        assert!(
            warnings.contains("cursor session U2: ACP store preferred over 1 legacy"),
            "warnings: {warnings}"
        );

        let empty = TempRoot::new("empty");
        let err = scan_cursor_sessions(empty.path()).expect_err("empty root must error");
        assert!(
            err.to_string()
                .contains("no Cursor chat stores found under"),
            "err: {err}"
        );
        let missing = TempRoot::new("missing").path().join("does-not-exist");
        let err = scan_cursor_sessions(&missing).expect_err("missing root must error");
        assert!(err.to_string().contains("root not found"), "err: {err}");
    }

    #[test]
    fn accepts_ts_synthetic_meta_only_store_and_direct_subdir_roots() {
        // Mirrors `buildSyntheticLegacyStore.ts`: blobs table created but
        // empty, only the meta record is inserted (hex or raw JSON), and
        // `createdAt` is an ISO timestamp string.
        let root = TempRoot::new("metaonly");
        let wsh = workspace_hash_from_path("/work/synthetic");
        let hex_dir = root.path().join("chats").join(&wsh).join("uuid-hex");
        write_legacy_store(
            &hex_dir.join("store.db"),
            "record",
            &hex::encode(
                json!({
                    "agentId": "synthetic-agent",
                    "latestRootBlobId": "synthetic-root",
                    "name": "synthetic legacy chat",
                    "mode": "agent",
                    "createdAt": "2025-07-19T22:21:00.000Z",
                    "lastUsedModel": "composer-2.5"
                })
                .to_string()
                .as_bytes(),
            ),
            &[],
        );
        let json_dir = root.path().join("acp-sessions").join("uuid-json");
        write_legacy_store(
            &json_dir.join("store.db"),
            "record",
            &json!({
                "agentId": "synthetic-agent",
                "latestRootBlobId": "synthetic-root",
                "name": "synthetic raw chat",
                "createdAt": "2025-07-19T22:21:00.000Z"
            })
            .to_string(),
            &[],
        );

        let parsed = parse_cursor_transcripts(root.path()).expect("parse meta-only stores");
        assert_eq!(parsed.sessions.len(), 2);
        let hex_session = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == "uuid-hex")
            .expect("hex meta session");
        assert_eq!(hex_session.title.as_deref(), Some("synthetic legacy chat"));
        assert_eq!(hex_session.model.as_deref(), Some("composer-2.5"));
        assert_eq!(hex_session.created_at, T0);
        assert_eq!(hex_session.updated_at, T0);
        assert!(hex_session.messages.is_empty());
        assert!(hex_session.events.is_empty());
        assert!(
            hex_session
                .warnings
                .iter()
                .any(|warning| warning.contains("blobs table is empty")),
            "warnings: {:?}",
            hex_session.warnings
        );
        let json_session = parsed
            .sessions
            .iter()
            .find(|session| session.session_id == "uuid-json")
            .expect("raw meta session");
        assert_eq!(json_session.title.as_deref(), Some("synthetic raw chat"));
        assert_eq!(json_session.created_at, T0);

        // Pointing --store directly at a `chats/` directory also works.
        let scan = scan_cursor_sessions(&root.path().join("chats")).expect("scan chats dir");
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(
            scan.candidates[0].session_id_hint.as_deref(),
            Some("uuid-hex")
        );
    }
}
