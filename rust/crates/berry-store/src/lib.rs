//! MySQL persistence layer for Berry (`berry-store`).
//!
//! Single clean baseline schema (`migrations/0001_init.sql`). All ordering
//! authority lives in `append_event`: epoch comes from the session row, seq
//! is allocated per `(session_id, epoch)` under a `SELECT ... FOR UPDATE`
//! lock on `session_event_heads`, and `(session_id, event_id)` is unique so
//! replays are idempotent.

mod auth;
mod bind;
mod bots;
mod catalog;
mod checkpoints;
mod devices;
mod drafts;
mod error;
mod events;
mod file_shares;
mod files;
mod fork;
pub mod ingest_metrics;
mod lineage;
mod lineage_events;
mod lineage_tx;
mod machine_tokens;
mod machines;
mod maintenance;
mod messages;
mod model_usage;
mod models;
mod notices;
mod observations;
mod projection;
mod push;
mod queue;
mod read_state;
mod relay;
mod retention;
mod runner_builds;
mod runner_resumes;
mod search;
mod session_state;
mod session_tasks;
mod sessions;
mod settings;
pub mod sql_metrics;
mod store;
mod telemetry;
mod turn_jobs;
mod usage;

pub use auth::FirstUserOutcome;
pub use bind::{BindCodeRow, BindRedeemOutcome};
pub use bots::{
    BOT_ITEM_EVENTS_LIMIT, BotItemEventRow, BotItemPatch, BotItemRow, BotPatch, BotRow, NewBot,
    NewBotItem, NewBotItemEvent, NewSessionReceipt, OPEN_ITEM_STATUSES, SessionReceiptRow,
};
pub use catalog::{
    CatalogData, CatalogMachineRow, CatalogModelRow, CatalogSourceRow, CatalogState,
};
pub use checkpoints::{EpochCutRow, PROJECTION_CHECKPOINT_VERSION, SessionStateBlobRow};
pub use devices::{DeviceRegistration, token_hash};
pub use drafts::{DraftRow, NewDraft};
pub use error::{Result, StoreError};
pub use file_shares::{FileShareLinkRow, NewFileShareLink};
pub use fork::{MessageCut, PromptCut};
pub use ingest_metrics::{
    INGEST_BUCKETS, IngestLagSnapshot, append_tx_snapshot, ingest_lag_snapshots,
};
pub use lineage_events::{TranscriptEventRow, TranscriptKinds};
pub use machine_tokens::MachineTokenRow;
pub use maintenance::{ExpiredUploadsPrune, MaintenanceStatus};
pub use messages::extract_searchable_text;
pub use models::*;
pub use notices::OutboxRow;
pub use observations::{NewObservation, ObservationFilter, ObservationRow};
pub use projection::{
    CompactionEntry, DiffEntry, ErrorEntry, ErrorRetryEntry, GoalCommandEntry, ImageEntry,
    MAX_PROJECTED_ARTIFACTS, MAX_PROJECTED_COMPACTIONS, MAX_PROJECTED_ERRORS,
    MAX_PROJECTED_GOAL_COMMANDS, MAX_PROJECTED_NOTICES, MAX_PROJECTED_THREADS, MAX_PROJECTED_TURNS,
    MAX_PROJECTED_USAGE_ROUND_SUMMARIES, NoticeEntry, PromptEntry, SessionModeState,
    SessionProjection, SessionStateProjection, TurnEntry, WaitEntry, status_summary,
};
pub use push::PushSubscriptionRow;
pub use relay::{NewRelayToken, RelayTokenRow};
pub use retention::PruneReport;
pub use runner_builds::{NewRunnerBuild, RunnerBuildRow};
pub use runner_resumes::RunnerResumeRow;
pub use session_state::ConsistentSessionSnapshot;
pub use session_tasks::{
    KIND_QUEUE, KIND_REPEAT, MAX_ACTIVE_PER_SESSION, MAX_INTERVAL_MS, MAX_ITEM_CHARS,
    MAX_QUEUE_ITEMS, MIN_INTERVAL_MS, NewSessionTask, NewSessionTaskRun, RUN_PREVIEW_CHARS,
    RUN_RETENTION_MS, RUN_RETENTION_ROWS, STATE_ACTIVE, STATE_PAUSED, SessionTaskRow,
    SessionTaskRunRow, SessionTaskSummary, run_preview,
};
pub use settings::{HubAuditRow, HubSettingRow};
pub use sql_metrics::{SQL_BUCKETS, SqlQuerySnapshot, sql_query_snapshots};
pub use store::{DbPoolHealth, DbPoolSnapshot, DbSinglePoolSnapshot, Store};
pub use telemetry::{
    NewTelemetryEvent, TelemetryBucket, TelemetryEventRow, TelemetryFilter, TelemetrySummary,
};
pub use turn_jobs::{outcome_token, queued_blocked_by};
pub use usage::{UsageFilter, UsageSummary};
