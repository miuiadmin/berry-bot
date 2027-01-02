//! Berry runner (M1): connects to a Berry hub over WebSocket, receives
//! prompt/cancel/respond-permission/respond-question commands, drives a local
//! agent adapter (ACP, Claude CLI or mock) and streams unified `BerryEvent`s
//! back to the hub.

mod adapters;
pub(crate) mod child_env;
pub mod model_gateway;
pub use adapters::acp;
pub use adapters::acp::options as acp_options;
pub use adapters::acp::parse as acp_parse;
pub use adapters::claude;
pub use adapters::claude::interactions as claude_interactions;
pub use adapters::codex;
pub use adapters::codex::launch as codex_launch;
pub use adapters::codex::parse as codex_parse;
pub use adapters::pi;
pub use adapters::pi::extension as pi_extension;

pub use kit::adapter;
pub mod ab;
pub mod ab_commands;
pub mod agent_sessions;
pub(crate) mod agent_sessions_extra;
pub mod attachments;
pub mod auth;
pub mod background;
pub mod bot_launch;
pub mod bot_tools;
pub mod bot_tools_peers;
pub mod cli;
pub mod collect;
pub mod commands;
pub mod compaction;
pub mod config;
pub mod cursor_store;
pub mod diag;
pub mod doctor;
pub mod dsh_bridges;
pub mod dsh_notices;
pub mod file_transfer;
pub mod flavors;
pub mod goal;
pub mod history;
pub mod host_health;
pub mod hub_failover;
pub mod kit;
pub mod local;
mod local_fs;
pub mod machine_id;
pub mod mcp_bridge;
pub mod mcp_http;
pub mod model_launch;
pub mod ota_package;
pub mod ota_verify;
pub mod permission;
pub mod permission_rules;
pub mod probe;
pub mod process;
pub mod prompt_dedup;
pub mod question;
pub mod registry;
pub mod relay_calls;
pub mod relay_link;
pub mod sensitive_paths;
pub mod session_tools;
pub mod spool;
pub mod state;
pub mod stream_hold;
pub mod subagent;
pub mod tasks;
pub mod terminal;
pub mod tool_transport;
pub mod turn;
pub mod turn_files;
pub mod turn_notices;
pub mod upgrade;
pub mod usage;
pub mod util;
pub mod workflow;
pub mod worktree;
pub mod ws;
pub mod ws_commands;

pub use config::{Cli, Command, DEFAULT_HEARTBEAT_MS, PermissionMode, RunArgs, RunnerConfig};
pub use flavors::{
    AcpFlavor, apply_flavor_env, find_flavor, flavor_specs, resolve_dsh_command,
    resolve_flavor_command, supported_agents,
};
pub use kit::adapter::{
    AdapterEvent, AdapterOutcome, AgentAdapter, TurnContext, adapters_from_spec,
    adapters_from_spec_with_permissions, default_channel,
};
pub use permission::{PermissionBroker, PermissionDecision, PermissionRegistration};
pub use question::{QuestionBroker, QuestionDecision, QuestionRegistration};
pub use turn::{TurnRunner, now_ms};
pub use ws::{run_forever, run_once};

/// Run the runner forever with a fresh shutdown token.
pub async fn run(config: RunnerConfig) -> Result<(), String> {
    run_forever(config, tokio_util::sync::CancellationToken::new()).await
}

/// Entry for the runtime CLI (`berry-bot runtime ...` and legacy `berry-runner`).
///
/// `args` are the arguments after the program name (runner subcommand first;
/// `mcp-bridge` is the hidden stdio bridge entry spawned with `current_exe()`).
pub async fn run_entry(args: Vec<String>) -> i32 {
    if args.first().map(String::as_str) == Some("mcp-bridge") {
        if let Err(err) = mcp_bridge::run(&args).await {
            eprintln!("berry mcp-bridge: {err}");
            return 1;
        }
        return 0;
    }
    // Berry 2.1 (`RC-P4`): apply any staged OTA binary at the earliest point
    // in process startup before heavy initialization or CLI execution.
    if let Ok(true) = upgrade::apply_staged_at_start() {
        return 0;
    }
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();

    let mut argv = vec!["berry-bot".to_string()];
    argv.extend(args);
    let cli = match <config::Cli as clap::Parser>::try_parse_from(argv) {
        Ok(cli) => cli,
        Err(err) => {
            let _ = err.print();
            return if err.use_stderr() { 2 } else { 0 };
        }
    };
    cli::execute(cli).await
}
