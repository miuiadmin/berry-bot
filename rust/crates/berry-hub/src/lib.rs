//! `berry-hub`: M1 hub core (REST + runner/client WebSocket endpoints).

pub mod activity;
pub mod agent_profile;
pub mod alerts;
pub mod auth;
pub mod auth_http;
pub mod availability;
pub mod bind;
pub mod blobs;
pub mod bootstrap;
pub mod bots;
pub mod bots_items;
pub mod catalog;
pub mod config;
pub mod db_exec;
pub mod devices_http;
pub mod directory;
pub mod drafts;
pub mod error;
pub mod files;
pub mod fork_http;
pub mod gateway_dispatch;
pub mod http;
pub mod http_guard;
pub mod list_changes;
pub mod machine_local;
pub mod machines_http;
pub mod maintenance;
pub mod mcp_http;
pub mod messages_http;
pub mod metrics_http;
pub mod mode_goal_http;
pub mod model_catalog;
pub mod model_catalog_http;
pub mod model_keys;
pub mod modes;
pub mod native_push;
pub mod notice_planner;
pub mod notify;
pub mod otlp_logs;
pub mod peer_tools;
pub mod prompt_delivery;
pub mod push;
pub mod queue;
pub mod queue_reconcile;
pub(crate) mod queue_wait;
pub mod receipts;
pub mod relay;
pub mod relay_metrics;
pub mod rpc_metrics;
pub mod runner_builds;
pub mod search_usage_http;
pub mod session_events;
pub(crate) mod session_fence;
pub mod session_ops;
pub mod session_restarts;
pub mod session_tasks;
pub mod session_tasks_http;
pub mod session_tools;
pub mod session_view;
pub mod sessions_http;
pub mod sse_snapshot_http;
pub mod state;
pub mod telemetry;
pub mod terminal;
pub mod timeline;
pub mod tool_images;
pub mod transcript;
pub mod turn_notices;
pub mod watchdog;
pub mod workflow;
pub mod ws_client;
pub mod ws_runner;
pub mod ws_runner_state;
pub mod ws_util;

pub use catalog::{CatalogError, LoadedModelCatalog, filter_models_for_agent, load_model_catalog};
pub use config::{Config, ConfigError, PushConfig};
pub use error::ApiError;
pub use http::router;
pub use notify::{NotificationMessage, Notifier, NotifyConfig, TurnEndMode, build_messages_for};
pub use state::AppState;
pub use workflow::{
    WorkflowOutcome, WorkflowPlan, WorkflowPlanPhase, normalize_workflow_outcome,
    normalize_workflow_record, normalize_workflow_started, parse_workflow_input,
    parse_workflow_result, strip_workflow_truncation_markers, workflow_event_for_tool,
    workflow_phase_status,
};
