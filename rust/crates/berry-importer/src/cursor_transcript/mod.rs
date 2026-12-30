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

mod bubble;
mod composer;
mod import;
use bubble::*;
use composer::*;
pub use import::{import_cursor_sessions, import_cursor_sessions_async, parse_cursor_transcripts};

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
