//! MySQL persistence layer for Berry (`berry-store`).
//!
//! Single clean baseline schema (`migrations/0001_init.sql`). All ordering
//! authority lives in `append_event`: epoch comes from the session row, seq
//! is allocated per `(session_id, epoch)` under a `SELECT ... FOR UPDATE`
//! lock on `session_event_heads`, and `(session_id, event_id)` is unique so
//! replays are idempotent.

mod auth;
mod bind;
mod catalog;
mod devices;
mod error;
mod events;
mod files;
mod fork;
mod machines;
mod maintenance;
mod messages;
mod models;
mod observations;
mod projection;
mod queue;
mod read_state;
mod relay;
mod retention;
mod search;
mod session_state;
mod sessions;
mod settings;
mod store;
mod telemetry;
mod usage;

pub use auth::FirstUserOutcome;
pub use bind::{BindCodeRow, BindRedeemOutcome};
pub use catalog::{
    CatalogData, CatalogMachineRow, CatalogModelRow, CatalogSourceRow, CatalogState,
};
pub use devices::token_hash;
pub use error::{Result, StoreError};
pub use maintenance::{ExpiredUploadsPrune, MaintenanceStatus};
pub use models::*;
pub use observations::{NewObservation, ObservationFilter, ObservationRow};
pub use projection::{
    CompactionEntry, DiffEntry, ErrorEntry, ErrorRetryEntry, GoalCommandEntry, ImageEntry,
    MAX_PROJECTED_ARTIFACTS, MAX_PROJECTED_COMPACTIONS, MAX_PROJECTED_ERRORS,
    MAX_PROJECTED_GOAL_COMMANDS, MAX_PROJECTED_NOTICES, MAX_PROJECTED_THREADS, MAX_PROJECTED_TURNS,
    MAX_PROJECTED_USAGE_ROUND_SUMMARIES, NoticeEntry, PromptEntry, SessionModeState,
    SessionStateProjection, TurnEntry, WaitEntry,
};
pub use relay::{NewRelayToken, RelayTokenRow};
pub use retention::PruneReport;
pub use settings::{HubAuditRow, HubSettingRow};
pub use store::Store;
pub use telemetry::{
    NewTelemetryEvent, TelemetryBucket, TelemetryEventRow, TelemetryFilter, TelemetrySummary,
};
pub use usage::{UsageFilter, UsageSummary};
