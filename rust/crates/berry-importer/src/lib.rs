//! `berry-importer` — one-shot migration from the legacy Berry/Hapi SQLite
//! database into the new MySQL store (`berry-store`).
//!
//! Scope of this first slice (M3 B11):
//!
//! * Read the legacy `sessions` / `messages` tables read-only (columns are
//!   detected dynamically so older schema revisions with missing columns still
//!   import; the zstd-compressed `messages.content` BLOB form is decoded).
//! * Map sessions into `sessions` rows (preserving ids, timestamps, title from
//!   `metadata.name`, agent flavor, cwd, model, metadata).
//! * Decode the three legacy message families (`output` / `codex` / `event`)
//!   into displayable `messages` projection rows plus replay `BerryEvent`s
//!   (`message.settled`, `thinking.settled`, `tool.started|completed|failed`,
//!   `plan.updated`, `context.compaction.summary`, `goal.*`, `error.occurred`).
//! * Be idempotent: deterministic `eventId`s (`derive_event_id`) make a second
//!   run dedupe every event; sessions/messages upsert by id.
//!
//! K-03 (third-party local session importers): [`claude_transcript`] scans
//! Claude Code local transcripts (`~/.claude/projects/**/*.jsonl`) and writes
//! them into the same MySQL store using the same session/message/event
//! semantics (origin `replay`, deterministic `eventId`s, idempotent
//! sessions/messages).
//!
//! K-05 first slice: [`codex_transcript`] imports Codex local rollout
//! transcripts (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`) with the same
//! replay / idempotency contract.
//!
//! K-05 second slice: [`opencode_transcript`] imports OpenCode local sessions
//! from `~/.local/share/opencode/opencode.db` (v1 `session`/`message`/`part`
//! and v2 `session_v2`/`session_message` schemas) with the `storage/` JSON
//! file layout as a fallback, under the same replay / idempotency contract.
//!
//! K-05 third slice: [`pi_transcript`] imports Pi local sessions
//! (`~/.pi/agent/sessions/**/*.jsonl`, or `$PI_CODING_AGENT_SESSION_DIR` /
//! `$PI_CODING_AGENT_DIR/sessions`) using the same replay / idempotency
//! contract.
//!
//! K-04: [`cursor_transcript`] imports Cursor local sessions from the chat
//! stores the legacy TS migrator discovers (`~/.cursor/chats/<md5(cwd)>/<uuid>/
//! store.db` and `~/.cursor/acp-sessions/<uuid>/store.db`) plus the desktop
//! `state.vscdb` composer/bubble projection, under the same replay /
//! idempotency contract.
//!
//! Legacy decoding is allowed to live ONLY here (ADR 0001).

pub mod bots;
pub mod catalog;
pub mod claude_transcript;
pub mod cli;
pub mod codex_transcript;
pub mod cursor_transcript;
pub mod decode;
pub mod import;
pub mod legacy_sqlite;
pub mod opencode_transcript;
pub mod pi_transcript;
pub mod tasks;

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// Errors surfaced by the importer.
#[derive(Debug, thiserror::Error)]
pub enum ImportError {
    #[error("legacy sqlite file not found: {0}")]
    SqliteNotFound(PathBuf),
    #[error("legacy sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("mysql store error: {0}")]
    Store(#[from] berry_store::StoreError),
    #[error("mysql error: {0}")]
    Sqlx(#[from] sqlx::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid legacy sqlite schema: {0}")]
    InvalidSchema(String),
    #[error("invalid import options: {0}")]
    InvalidOptions(String),
    #[error("runtime error: {0}")]
    Runtime(String),
}

/// Statistics for one import run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportReport {
    /// Legacy sessions seen in the SQLite `sessions` table.
    pub sessions_total: u64,
    /// Sessions newly inserted into MySQL on this run.
    pub sessions_created: u64,
    /// Sessions that already existed in MySQL (left unchanged except a
    /// missing title repair).
    pub sessions_existing: u64,
    /// Legacy message rows seen in the SQLite `messages` table.
    pub messages_total: u64,
    /// Messages projected (upserted) into the MySQL `messages` table.
    pub messages_imported: u64,
    /// Messages not projected (invalid/oversized id, unknown session).
    pub messages_skipped: u64,
    /// Events newly appended to `session_events`.
    pub events_created: u64,
    /// Events that already existed (same deterministic `event_id`).
    pub events_deduplicated: u64,
    /// With `existing_only`: old sessions that are not on this hub, left
    /// alone rather than brought back.
    #[serde(default)]
    pub sessions_absent: u64,
    /// Old sessions deleted on this hub, left deleted whatever mode the
    /// import ran in (the hub keeps a tombstone for each).
    #[serde(default)]
    pub sessions_tombstoned: u64,
    /// Sessions the old hub had archived, archived here by this import.
    #[serde(default)]
    pub sessions_archived: u64,
    /// With `existing_only`: old messages deleted on this hub, left deleted.
    #[serde(default)]
    pub messages_tombstoned: u64,
    /// Prompts that read `queued` here though the old hub no longer has them
    /// — it prunes only what the agent took — noted as taken.
    #[serde(default)]
    pub messages_pruned_taken: u64,
    /// Rows in the legacy `machines` table. Imported as offline machines so
    /// imported sessions keep pointing at a machine the hub knows (legacy
    /// SQLite importer only; `0` elsewhere).
    #[serde(default)]
    pub machines_total: u64,
    /// Machines registered (get-or-create) into MySQL on this run. A machine
    /// that already has a row is only filled in where it was blank, so a
    /// connected runner is never disturbed.
    #[serde(default)]
    pub machines_registered: u64,
    /// Rows in the legacy `session_tasks` table (`legacy-tasks` only).
    #[serde(default)]
    pub tasks_total: u64,
    /// Tasks written into MySQL on this run (a task already there is left
    /// as it is).
    #[serde(default)]
    pub tasks_imported: u64,
    /// Active tasks that came over paused, because the old hub still runs
    /// beside the new one.
    #[serde(default)]
    pub tasks_paused_by_import: u64,
    /// Rows in the legacy `session_task_runs` table, and those written.
    #[serde(default)]
    pub task_runs_total: u64,
    #[serde(default)]
    pub task_runs_imported: u64,
    /// Rows in the legacy `bots`, `bot_items`, `bot_item_events` and
    /// `session_receipts` tables (`legacy-bots` only), and those written.
    #[serde(default)]
    pub bots_total: u64,
    #[serde(default)]
    pub bots_imported: u64,
    #[serde(default)]
    pub bot_items_total: u64,
    #[serde(default)]
    pub bot_items_imported: u64,
    #[serde(default)]
    pub bot_item_events_total: u64,
    #[serde(default)]
    pub bot_item_events_imported: u64,
    #[serde(default)]
    pub receipts_total: u64,
    #[serde(default)]
    pub receipts_imported: u64,
    /// Human-readable diagnostics (aggregated; never one line per row).
    pub warnings: Vec<String>,
    /// Number of transcript files discovered by local-transcript importers
    /// (K-03). `None` for the legacy SQLite importer (no file scan).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files_total: Option<usize>,
    /// Grouped counts of the legacy states the reconciliation names — delivery
    /// states, archived sessions and their reasons, read watermark, machine
    /// and pins — counted while reading the old database (dry run and apply
    /// alike). An independent SQL grouping of the same SQLite file must give
    /// the same numbers: see `deploy/scripts/reconcile-legacy-import.ts`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_states: Option<LegacyStateCounts>,
    /// True when the run only read the old database and wrote nothing.
    pub dry_run: bool,
    /// Wall-clock duration of the run.
    pub duration_ms: u64,
}

/// Legacy-state grouping reported with [`ImportReport::legacy_states`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyStateCounts {
    pub sessions: LegacySessionStates,
    pub messages: LegacyMessageStates,
    /// Rows in the legacy `machines` table.
    pub machines: u64,
}

/// How the old hub's sessions stood: archived or not (and why), with a read
/// watermark, naming a machine, pinned.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacySessionStates {
    pub total: u64,
    /// `metadata.lifecycleState` is `archived`.
    pub archived: u64,
    /// Archived sessions counted under the `metadata.archiveReason` the old
    /// hub wrote (`(none)` when absent or blank).
    pub archive_reason: std::collections::BTreeMap<String, u64>,
    /// Archived by the old hub itself (`Hub restart`, `Session crashed`) —
    /// its own bookkeeping, not what the owner wanted: an import leaves those
    /// active here.
    pub archived_by_hub: u64,
    /// Archived by a person or another tool: an import archives them here too.
    pub archived_by_owner: u64,
    /// Sessions with a read watermark in the old single-reader model
    /// (`read_revision > 0`).
    pub with_read_watermark: u64,
    /// Sessions naming a machine (`machine_id` column or `metadata.machineId`).
    pub with_machine: u64,
    pub pinned: u64,
    pub global_pinned: u64,
}

/// How the old hub's messages stood by delivery state and whether the agent
/// had taken them (`invoked_at`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyMessageStates {
    pub total: u64,
    pub groups: Vec<LegacyMessageStateGroup>,
}

/// One `(delivery_state, invoked_at IS NULL)` group of legacy messages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LegacyMessageStateGroup {
    /// `delivery_state` as stored; `None` when the column is absent or NULL.
    pub delivery_state: Option<String>,
    /// `invoked_at` is NULL (no agent has taken it).
    pub invoked_at_null: bool,
    pub count: u64,
}

pub use bots::{import_legacy_bots, import_legacy_bots_async};
pub use catalog::{CatalogImportReport, import_catalog, import_catalog_async};
pub use claude_transcript::{
    import_claude_transcripts, import_claude_transcripts_async, scan_claude_transcripts,
};
pub use codex_transcript::{
    import_codex_transcripts, import_codex_transcripts_async, scan_codex_transcripts,
};
pub use cursor_transcript::{
    import_cursor_sessions, import_cursor_sessions_async, parse_cursor_transcripts,
    scan_cursor_sessions,
};
pub use import::{
    LegacyOptions, import_legacy_sqlite, import_legacy_sqlite_async, import_legacy_sqlite_with,
    import_legacy_sqlite_with_async, register_legacy_machines, register_legacy_machines_async,
    register_legacy_machines_with, register_legacy_machines_with_async,
};
pub use opencode_transcript::{
    import_opencode_transcripts, import_opencode_transcripts_async, parse_opencode_transcripts,
    scan_opencode_sessions,
};
pub use pi_transcript::{
    import_pi_transcripts, import_pi_transcripts_async, parse_pi_transcript, parse_pi_transcripts,
    scan_pi_sessions,
};
pub use tasks::{import_legacy_tasks, import_legacy_tasks_async};
