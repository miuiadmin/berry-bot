//! Berry runner (M1): connects to a Berry hub over WebSocket, receives
//! prompt/cancel/respond-permission/respond-question commands, drives a local
//! agent adapter (ACP, Claude CLI or mock) and streams unified `BerryEvent`s
//! back to the hub.

pub mod acp;
pub mod acp_options;
pub mod acp_parse;
pub mod adapter;
pub mod agent_sessions;
pub mod attachments;
pub mod auth;
pub mod background;
pub mod bot_launch;
pub mod bot_tools;
pub mod claude;
pub mod claude_interactions;
pub mod cli;
pub mod codex;
pub mod codex_launch;
pub mod codex_parse;
pub mod collect;
pub mod commands;
pub mod compaction;
pub mod config;
pub mod diag;
pub mod doctor;
pub mod dsh_bridges;
pub mod flavors;
pub mod goal;
pub mod history;
pub mod kit;
pub mod local;
pub mod machine_id;
pub mod mcp_bridge;
pub mod mcp_http;
pub mod model_launch;
pub mod permission;
pub mod permission_rules;
pub mod pi;
pub mod pi_extension;
pub mod probe;
pub mod process;
pub mod prompt_dedup;
pub mod question;
pub mod registry;
pub mod relay_calls;
pub mod sensitive_paths;
pub mod session_tools;
pub mod spool;
pub mod state;
pub mod stream_hold;
pub mod subagent;
pub mod tasks;
pub mod terminal;
pub mod turn;
pub mod turn_files;
pub mod turn_notices;
pub mod upgrade;
pub mod usage;
pub mod util;
pub mod workflow;
pub mod ws;

pub use adapter::{
    AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext, adapters_from_spec,
    adapters_from_spec_with_permissions, default_channel,
};
pub use config::{Cli, Command, DEFAULT_HEARTBEAT_MS, PermissionMode, RunArgs, RunnerConfig};
pub use flavors::{
    AcpFlavor, apply_flavor_env, find_flavor, flavor_specs, resolve_dsh_command,
    resolve_flavor_command, supported_agents,
};
pub use permission::{PermissionBroker, PermissionDecision, PermissionRegistration};
pub use question::{QuestionBroker, QuestionDecision, QuestionRegistration};
pub use turn::{TurnRunner, now_ms};
pub use ws::{run_forever, run_once};

/// Run the runner forever with a fresh shutdown token.
pub async fn run(config: RunnerConfig) -> Result<(), String> {
    run_forever(config, tokio_util::sync::CancellationToken::new()).await
}
