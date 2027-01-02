//! Pure Rust thin-shell CLI library (used by `berry-bot` and legacy `berry` binary; `2.1-W2-01`).
//!
//! Single CLI-First control plane over Hub's `POST /api/v1/tools/call` and
//! `GET /api/v1/tools/catalog` (plus local `berry-plugin` overlay inspection).
//!
//! Deterministic exit codes for agent shells & automation:
//! - `0`: tool call succeeded (`status == "ok"`)
//! - `2`: human approval required (`status == "pending_approval"` — exits
//!   immediately with `approvalId` + `argsSha256`, never blocking Bash)
//! - `3`: permission denied (`403`)
//! - `1`: transport / usage / execution error

use std::path::PathBuf;
use std::process::ExitCode;

mod send;
#[cfg(windows)]
mod win_pipe;

use berry_plugin::{
    OverlayDocument, PluginRuntime, compose_overlays, refuse_secrets, validate_webhook_plugin,
};
use clap::{Parser, Subcommand};
use serde_json::{Value, json};

pub const EXIT_OK: u8 = 0;
pub const EXIT_ERR: u8 = 1;
pub const EXIT_PENDING_APPROVAL: u8 = 2;
pub const EXIT_PERMISSION_DENIED: u8 = 3;

#[derive(Debug, Parser)]
#[command(
    name = "berry-bot",
    version,
    about = "Berry Bot unified CLI control plane"
)]
pub(crate) struct Cli {
    /// Hub base URL (defaults to `BERRY_HUB_URL`).
    #[arg(long, global = true)]
    hub: Option<String>,
    /// Bearer token (defaults to `BERRY_TOKEN` / `BERRY_CLIENT_TOKEN`).
    #[arg(long, global = true)]
    token: Option<String>,
    /// Optional idempotency key forwarded to mutating tool calls.
    #[arg(long, global = true)]
    idempotency_key: Option<String>,
    /// Print human-readable pretty JSON instead of compact single-line JSON.
    #[arg(long, global = true)]
    pretty: bool,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Print compile-time CLI build stamp JSON (`2.2-W0-10` / P9).
    Version,
    /// List tools visible to the current caller (`GET /api/v1/tools/catalog`).
    Catalog,
    /// Invoke any registered Berry or plugin tool (`POST /api/v1/tools/call`).
    Call {
        tool: String,
        #[arg(long, default_value = "{}")]
        args: String,
        #[arg(long)]
        session_id: Option<String>,
    },
    /// Peer session shortcuts.
    Peer {
        #[command(subcommand)]
        action: PeerCommands,
    },
    /// Send a notification to the session owner (`notify`).
    Notify {
        message: String,
        #[arg(long)]
        title: Option<String>,
    },
    /// Session shortcuts.
    Session {
        #[command(subcommand)]
        action: SessionCommands,
    },
    /// Search session messages across the caller's namespace (`session_search`).
    Search {
        query: String,
        #[arg(long)]
        limit: Option<u64>,
    },
    /// List machines visible to the caller (`list_machines`).
    Machines,
    /// Inspect or manage the bound session's goal (`goal`).
    Goal {
        #[arg(long)]
        action: Option<String>,
        #[arg(long)]
        objective: Option<String>,
    },
    /// Inspect or manage session tasks (`session_task`).
    Tasks {
        #[arg(long, default_value = "list")]
        action: String,
    },
    /// BotHome ledger items: list, show, add, set, done, ask or comment (`bot_item`).
    #[command(name = "bot-item", visible_alias = "bot_item")]
    BotItem {
        /// list | show | add | set | done | ask | comment.
        #[arg(long, default_value = "list")]
        action: String,
        /// Item number (#) or id (show / set / done / ask / comment).
        #[arg(long = "item-id", alias = "item")]
        item_id: Option<String>,
        /// Short deliverable or decision title (add / set).
        #[arg(long)]
        title: Option<String>,
        /// Context, scope and done criteria; the result once it lands (add / set / ask).
        #[arg(long)]
        detail: Option<String>,
        /// planned | working | waiting | done | canceled.
        #[arg(long)]
        status: Option<String>,
        /// Structured question as JSON, e.g. '{"question":"Ship?","options":["Yes","No"],"recommended":0}' (ask).
        #[arg(long)]
        ask: Option<String>,
        /// Comment text (comment).
        #[arg(long)]
        text: Option<String>,
        /// Worker session doing this item; omit to leave unchanged, empty to detach (set).
        #[arg(long = "worker-session-id")]
        worker_session_id: Option<String>,
        /// Epoch ms to hide the item until; 0 clears (set).
        #[arg(long = "snooze-until")]
        snooze_until: Option<i64>,
        /// list: include done and canceled items too.
        #[arg(long)]
        all: bool,
    },
    /// BotHome schedules: list, add, pause, resume or delete (`bot_task`).
    #[command(name = "bot-task", visible_alias = "bot_task")]
    BotTask {
        /// list | add | pause | resume | delete.
        #[arg(long, default_value = "list")]
        action: String,
        /// Task id or unique prefix (pause / resume / delete).
        #[arg(long = "task-id", alias = "task")]
        task_id: Option<String>,
        /// The prompt of a repeating or one-shot task.
        #[arg(long)]
        text: Option<String>,
        /// A prompt in a queue; repeat for more than one.
        #[arg(long = "prompt")]
        prompts: Vec<String>,
        /// Gap between runs: 90m, 2h, 1d, 1h30m.
        #[arg(long)]
        every: Option<String>,
        /// One-shot time: ISO 8601 or "in 30m".
        #[arg(long)]
        at: Option<String>,
        /// First run of a repeating / queue task: ISO 8601 or "in 30m".
        #[arg(long = "start-at")]
        start_at: Option<String>,
        /// Repeating task only: stop after this many sends.
        #[arg(long = "max-runs")]
        max_runs: Option<i64>,
    },
    /// Read-only inspection of a session's directory, files or git diff (`machine_local_read`).
    #[command(
        name = "machine-local-read",
        visible_alias = "machine_local_read",
        alias = "local-read"
    )]
    MachineLocalRead {
        /// directory | files | git_diff (positional, or pass --kind).
        #[arg(value_parser = ["directory", "files", "git_diff"])]
        kind: Option<String>,
        /// directory | files | git_diff (alternative to the positional KIND).
        #[arg(long = "kind", value_parser = ["directory", "files", "git_diff"])]
        kind_flag: Option<String>,
        /// Path to list / read / diff (directory defaults to the session's cwd).
        #[arg(long)]
        path: Option<String>,
        /// Session id or unique prefix to inspect instead of the bound session.
        #[arg(long = "session-id-prefix", alias = "session")]
        session_id_prefix: Option<String>,
        /// Bound session id (tools/call `sessionId`, for an unbound human caller).
        #[arg(long = "session-id")]
        session_id: Option<String>,
        /// files without --path: path fragment to match (default all files).
        #[arg(long)]
        query: Option<String>,
        /// files without --path: max paths to return.
        #[arg(long)]
        limit: Option<u64>,
        /// git_diff: diff the staged side.
        #[arg(long)]
        staged: bool,
    },
    /// List or inspect Berry skills (`skill_list` / `skill_lookup`).
    Skill {
        #[command(subcommand)]
        action: SkillCommands,
    },
    /// Inspect and compose Berry 2.1 plugin overlays locally (`PatchIndex` explain).
    Plugin {
        #[command(subcommand)]
        action: PluginCommands,
    },
    /// Ask the human user a structured question via Hub (`ask_user_question`, `RC-L1`).
    Ask {
        /// Question text shown to the user.
        prompt: String,
        #[arg(long)]
        title: Option<String>,
        /// Optional choices (pass multiple times: `--option A --option B`).
        #[arg(long = "option")]
        options: Vec<String>,
        #[arg(long)]
        multi_select: bool,
    },
    /// Send any local file or media (video, image, GIF, audio, PDF, APK, ZIP,
    /// or `-` stdin) directly to this Berry Bot chat (`P11` / `2.2-W2-07`).
    ///
    /// Works both inside an Agent turn (via `BERRY_TOOL_SOCK`, zero token
    /// exposure) and standalone from any terminal/script (`--hub`, `--token`,
    /// `--session`, or `~/.berry-rust/cli.json`).
    Send {
        /// One or more local file paths (pass `-` to read from stdin).
        #[arg(required = true)]
        paths: Vec<String>,
        /// Presentation mode: auto (inline for video/image/audio, card for other files),
        /// inline, card, or relay (upload relay blob only, no chat card).
        #[arg(long = "as", default_value = "auto")]
        mode: String,
        /// Optional display title shown on the media/file card.
        #[arg(long)]
        title: Option<String>,
        /// Optional caption / description shown under the media/file card.
        #[arg(long)]
        caption: Option<String>,
        /// Optional override filename (single file or `-` stdin).
        #[arg(long)]
        filename: Option<String>,
        /// Retention TTL (e.g. `30d`, `7d`, `24h`, `3600`, or `0` for no expiry).
        #[arg(long)]
        ttl: Option<String>,
        /// Retention TTL in seconds (legacy alias for `--ttl`).
        #[arg(long)]
        ttl_seconds: Option<i64>,
        /// Target session id (defaults to `BERRY_SESSION_ID`; required standalone unless `--as relay`).
        #[arg(long)]
        session: Option<String>,
        /// Skip automatic ffmpeg video poster frame extraction.
        #[arg(long)]
        no_poster: bool,
    },
    /// Display a local image file to the human user (`display_image`, `RC-L1`).
    DisplayImage {
        /// Path to the local image file.
        path: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        session: Option<String>,
    },
    /// Upload and deliver a local file to the human user as a chat download card (`send_file`).
    SendFile {
        /// Path to the local file to deliver.
        path: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        caption: Option<String>,
        #[arg(long)]
        filename: Option<String>,
        #[arg(long)]
        ttl_seconds: Option<i64>,
        #[arg(long = "as", default_value = "auto")]
        mode: String,
        #[arg(long)]
        session: Option<String>,
    },
    /// Cross-runtime / cross-machine file relay commands (`file_put`, `file_get`, `file_ls`).
    File {
        #[command(subcommand)]
        action: FileCommands,
    },
    /// Search workspace file paths locally via Runner (`local/search_files`).
    Find {
        query: String,
        #[arg(long)]
        limit: Option<u64>,
    },
    /// Bounded local workspace content search via Runner (`local/search_content`).
    Grep {
        query: String,
        #[arg(long)]
        limit: Option<u64>,
    },
}

#[derive(Debug, Subcommand)]
enum FileCommands {
    /// Upload a local file as a relay blob and print its fileId (`file_put`).
    Put {
        path: String,
        #[arg(long)]
        filename: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        ttl_seconds: Option<i64>,
    },
    /// Download a relayed/shared file by fileId to local disk (`file_get`).
    Get {
        file_id: String,
        #[arg(long)]
        out: Option<String>,
    },
    /// List available files in this session's namespace (`file_ls`).
    Ls {
        #[arg(long)]
        session_id: Option<String>,
        #[arg(long)]
        purpose: Option<String>,
        #[arg(long)]
        limit: Option<i64>,
    },
}

#[derive(Debug, Subcommand)]
enum PeerCommands {
    List {
        #[arg(long)]
        limit: Option<u64>,
    },
    Inspect {
        session_id_prefix: String,
        #[arg(long)]
        message_limit: Option<u64>,
    },
    Ping {
        session_id_prefix: String,
        message: String,
    },
    Spawn {
        message: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        machine: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum SessionCommands {
    /// Rename the bound session (`change_title`).
    Title { title: String },
    /// List background jobs of the bound session (`session_job`).
    Jobs,
}

#[derive(Debug, Subcommand)]
enum SkillCommands {
    /// List available Berry skills (`skill_list`).
    List,
    /// Load a Berry skill by exact name (`skill_lookup`).
    Lookup { name: String },
}

#[derive(Debug, Subcommand)]
enum PluginCommands {
    /// Compose one or more JSON overlay documents and emit resolved config + provenance.
    Explain {
        #[arg(required = true)]
        files: Vec<PathBuf>,
    },
    /// Validate one or more JSON overlay documents (composition, secrets, webhook netEgress).
    Validate {
        #[arg(required = true)]
        files: Vec<PathBuf>,
    },
}

pub(crate) fn emit_json(value: &Value, pretty: bool) {
    let text = if pretty {
        serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_string())
    } else {
        serde_json::to_string(value).unwrap_or_else(|_| "{}".to_string())
    };
    println!("{text}");
}

fn read_cli_config_file() -> Option<(Option<String>, Option<String>)> {
    let home = std::env::var_os("HOME")?;
    let path = PathBuf::from(home).join(".berry-rust").join("cli.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let hub = parsed
        .get("hub")
        .or_else(|| parsed.get("hubUrl"))
        .and_then(Value::as_str)
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty());
    let token = parsed
        .get("token")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Some((hub, token))
}

pub(crate) fn resolve_hub_and_token(cli: &Cli) -> Result<(String, String), String> {
    let cfg = read_cli_config_file();
    let hub = cli
        .hub
        .clone()
        .or_else(|| std::env::var("BERRY_HUB_URL").ok())
        .or_else(|| cfg.as_ref().and_then(|(h, _)| h.clone()))
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "missing Hub URL: pass --hub, set BERRY_HUB_URL, or configure ~/.berry-rust/cli.json"
                .to_string()
        })?;
    let token = cli
        .token
        .clone()
        .or_else(|| std::env::var("BERRY_TOKEN").ok())
        .or_else(|| std::env::var("BERRY_CLIENT_TOKEN").ok())
        .or_else(|| cfg.as_ref().and_then(|(_, t)| t.clone()))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "missing token: pass --token, set BERRY_TOKEN, or configure ~/.berry-rust/cli.json"
                .to_string()
        })?;
    Ok((hub, token))
}

fn map_tool_status_to_exit(http_status: u16, body: &Value) -> u8 {
    if http_status == 202 || body.get("status").and_then(Value::as_str) == Some("pending_approval")
    {
        return EXIT_PENDING_APPROVAL;
    }
    if http_status == 403 {
        return EXIT_PERMISSION_DENIED;
    }
    if (200..300).contains(&http_status) {
        return EXIT_OK;
    }
    EXIT_ERR
}

pub(crate) async fn invoke_tool(
    cli: &Cli,
    tool: &str,
    args: Value,
    session_id: Option<String>,
) -> u8 {
    if let Ok(sock) = std::env::var("BERRY_TOOL_SOCK")
        && !sock.trim().is_empty()
    {
        return invoke_via_tool_sock(
            sock.trim(),
            &json!({
                "method": "call",
                "tool": tool,
                "args": args,
                "sessionId": session_id,
                "idempotencyKey": cli.idempotency_key,
            }),
            cli.pretty,
        )
        .await;
    }
    let (hub, token) = match resolve_hub_and_token(cli) {
        Ok(v) => v,
        Err(msg) => {
            emit_json(
                &json!({"status": "error", "code": "config_error", "message": msg}),
                cli.pretty,
            );
            return EXIT_ERR;
        }
    };
    let client = reqwest::Client::new();
    let res = client
        .post(format!("{hub}{}", berry_tools::routes::TOOLS_CALL))
        .bearer_auth(&token)
        .json(&json!({
            "tool": tool,
            "args": args,
            "sessionId": session_id,
            "idempotencyKey": cli.idempotency_key,
        }))
        .send()
        .await;
    match res {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let body: Value = resp
                .json()
                .await
                .unwrap_or_else(|_| json!({"status": "error"}));
            emit_json(&body, cli.pretty);
            map_tool_status_to_exit(status, &body)
        }
        Err(err) => {
            emit_json(
                &json!({"status": "error", "code": "transport_error", "message": err.to_string()}),
                cli.pretty,
            );
            EXIT_ERR
        }
    }
}

async fn write_and_read_tool_response<S>(mut stream: S, line: &str) -> Result<String, &'static str>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    if stream.write_all(line.as_bytes()).await.is_err() {
        return Err("tool_sock_write_error");
    }
    let mut reader = BufReader::new(stream);
    let mut resp_line = String::new();
    if reader.read_line(&mut resp_line).await.unwrap_or(0) == 0 {
        return Err("tool_sock_eof");
    }
    Ok(resp_line)
}

async fn connect_and_exchange_tool_sock(
    sock_path: &str,
    line: &str,
) -> Result<String, &'static str> {
    #[cfg(unix)]
    {
        let stream = tokio::net::UnixStream::connect(sock_path)
            .await
            .map_err(|_| "tool_sock_unreachable")?;
        write_and_read_tool_response(stream, line).await
    }
    #[cfg(windows)]
    {
        let stream = win_pipe::connect(sock_path)
            .await
            .map_err(|_| "tool_sock_unreachable")?;
        write_and_read_tool_response(stream, line).await
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (sock_path, line);
        Err("tool_sock_unreachable")
    }
}

async fn invoke_via_tool_sock(sock_path: &str, payload: &Value, pretty: bool) -> u8 {
    let mut line = serde_json::to_string(payload).unwrap_or_else(|_| "{}".to_string());
    line.push('\n');
    let resp_line = match connect_and_exchange_tool_sock(sock_path, &line).await {
        Ok(line) => line,
        Err("tool_sock_unreachable") => {
            emit_json(
                &json!({
                    "status": "error",
                    "code": "tool_sock_unreachable",
                    "message": format!("failed to connect to BERRY_TOOL_SOCK={sock_path}"),
                }),
                pretty,
            );
            return EXIT_ERR;
        }
        Err("tool_sock_write_error") => {
            emit_json(
                &json!({"status": "error", "code": "tool_sock_write_error", "message": "failed to write request to BERRY_TOOL_SOCK"}),
                pretty,
            );
            return EXIT_ERR;
        }
        Err(_) => {
            emit_json(
                &json!({"status": "error", "code": "tool_sock_eof", "message": "empty response from BERRY_TOOL_SOCK"}),
                pretty,
            );
            return EXIT_ERR;
        }
    };
    let parsed: Value = serde_json::from_str(resp_line.trim()).unwrap_or_else(|_| json!({}));
    let status = parsed
        .get("httpStatus")
        .and_then(Value::as_u64)
        .unwrap_or(500) as u16;
    let body = parsed
        .get("body")
        .cloned()
        .unwrap_or_else(|| json!({"status": "error"}));
    emit_json(&body, pretty);
    map_tool_status_to_exit(status, &body)
}

fn run_plugin_explain(files: &[PathBuf], pretty: bool) -> u8 {
    let mut docs = Vec::with_capacity(files.len());
    for path in files {
        let raw = match std::fs::read_to_string(path) {
            Ok(s) => s,
            Err(err) => {
                emit_json(
                    &json!({"status": "error", "code": "io_error", "path": path, "message": err.to_string()}),
                    pretty,
                );
                return EXIT_ERR;
            }
        };
        let doc: OverlayDocument = match serde_json::from_str(&raw) {
            Ok(d) => d,
            Err(err) => {
                emit_json(
                    &json!({"status": "error", "code": "parse_error", "path": path, "message": err.to_string()}),
                    pretty,
                );
                return EXIT_ERR;
            }
        };
        docs.push(doc);
    }
    match compose_overlays(docs) {
        Ok((plugins, provenance)) => {
            emit_json(
                &json!({"status": "ok", "plugins": plugins, "provenance": provenance}),
                pretty,
            );
            EXIT_OK
        }
        Err(err) => {
            emit_json(
                &json!({"status": "error", "code": "overlay_rejected", "message": err.to_string()}),
                pretty,
            );
            EXIT_ERR
        }
    }
}

fn run_plugin_validate(files: &[PathBuf], pretty: bool) -> u8 {
    let mut docs = Vec::with_capacity(files.len());
    for path in files {
        let raw = match std::fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(err) => {
                emit_json(
                    &json!({"valid": false, "error": format!("read {}: {err}", path.display())}),
                    pretty,
                );
                return EXIT_ERR;
            }
        };
        let doc: OverlayDocument = match serde_json::from_str(&raw) {
            Ok(doc) => doc,
            Err(err) => {
                emit_json(
                    &json!({"valid": false, "error": format!("parse {}: {err}", path.display())}),
                    pretty,
                );
                return EXIT_ERR;
            }
        };
        docs.push(doc);
    }
    let (plugins, _) = match compose_overlays(docs) {
        Ok(res) => res,
        Err(err) => {
            emit_json(&json!({"valid": false, "error": err.to_string()}), pretty);
            return EXIT_ERR;
        }
    };
    for plugin in &plugins {
        if let Err(err) = refuse_secrets(&plugin.id, &plugin.config) {
            emit_json(&json!({"valid": false, "error": err.to_string()}), pretty);
            return EXIT_ERR;
        }
        if plugin.runtime == PluginRuntime::Tier2SignedWebhook
            && let Err(err) = validate_webhook_plugin(plugin)
        {
            emit_json(&json!({"valid": false, "error": err.to_string()}), pretty);
            return EXIT_ERR;
        }
    }
    let ids: Vec<&str> = plugins.iter().map(|p| p.id.as_str()).collect();
    emit_json(
        &json!({"valid": true, "plugins": plugins.len(), "ids": ids}),
        pretty,
    );
    EXIT_OK
}

fn cli_build_stamp_json() -> Value {
    let build_number = include_str!(concat!(env!("OUT_DIR"), "/build_number.txt"))
        .trim()
        .parse::<u64>()
        .ok()
        .filter(|&n| n > 0);
    let git_sha_raw = include_str!(concat!(env!("OUT_DIR"), "/build_git_sha.txt")).trim();
    let label_raw = include_str!(concat!(env!("OUT_DIR"), "/build_label.txt")).trim();
    let git_sha = if !git_sha_raw.is_empty() {
        git_sha_raw
    } else if !label_raw.is_empty() && label_raw != "unknown" {
        label_raw
    } else {
        ""
    };
    let built_at = include_str!(concat!(env!("OUT_DIR"), "/build_date.txt")).trim();
    let channel_raw = include_str!(concat!(env!("OUT_DIR"), "/build_channel.txt")).trim();
    let channel = if !channel_raw.is_empty() {
        channel_raw
    } else if build_number.is_some() || !git_sha.is_empty() {
        "prod"
    } else {
        "dev"
    };
    let target = include_str!(concat!(env!("OUT_DIR"), "/build_target.txt")).trim();
    let mut obj = serde_json::Map::new();
    obj.insert("version".into(), json!(env!("CARGO_PKG_VERSION")));
    if let Some(n) = build_number {
        obj.insert("buildNumber".into(), json!(n));
    }
    if !git_sha.is_empty() {
        obj.insert("gitSha".into(), json!(git_sha));
    }
    if !built_at.is_empty() {
        obj.insert("builtAt".into(), json!(built_at));
    }
    obj.insert("channel".into(), json!(channel));
    if !target.is_empty() {
        obj.insert("target".into(), json!(target));
    }
    Value::Object(obj)
}

/// Run the CLI with an explicit argv (argv[0] + arguments).
pub async fn run_args(args: Vec<String>) -> ExitCode {
    let cli = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(err) => {
            let _ = err.print();
            return ExitCode::from(if err.use_stderr() { 2 } else { 0 });
        }
    };
    let code = match &cli.command {
        Commands::Version => {
            emit_json(&cli_build_stamp_json(), cli.pretty);
            EXIT_OK
        }
        Commands::Catalog => {
            if let Ok(sock) = std::env::var("BERRY_TOOL_SOCK")
                && !sock.trim().is_empty()
            {
                return ExitCode::from(
                    invoke_via_tool_sock(sock.trim(), &json!({"method": "catalog"}), cli.pretty)
                        .await,
                );
            }
            match resolve_hub_and_token(&cli) {
                Ok((hub, token)) => {
                    let client = reqwest::Client::new();
                    match client
                        .get(format!("{hub}{}", berry_tools::routes::TOOLS_CATALOG))
                        .bearer_auth(&token)
                        .send()
                        .await
                    {
                        Ok(resp) => {
                            let status = resp.status().as_u16();
                            let body: Value = resp
                                .json()
                                .await
                                .unwrap_or_else(|_| json!({"status": "error"}));
                            emit_json(&body, cli.pretty);
                            map_tool_status_to_exit(status, &body)
                        }
                        Err(err) => {
                            emit_json(
                                &json!({"status": "error", "code": "transport_error", "message": err.to_string()}),
                                cli.pretty,
                            );
                            EXIT_ERR
                        }
                    }
                }
                Err(msg) => {
                    emit_json(
                        &json!({"status": "error", "code": "config_error", "message": msg}),
                        cli.pretty,
                    );
                    EXIT_ERR
                }
            }
        }
        Commands::Call {
            tool,
            args,
            session_id,
        } => match serde_json::from_str::<Value>(args) {
            Ok(parsed) => invoke_tool(&cli, tool, parsed, session_id.clone()).await,
            Err(err) => {
                emit_json(
                    &json!({"status": "error", "code": "invalid_args_json", "message": err.to_string()}),
                    cli.pretty,
                );
                EXIT_ERR
            }
        },
        Commands::Peer { action } => {
            match action {
                PeerCommands::List { limit } => {
                    invoke_tool(
                        &cli,
                        berry_tools::names::LIST_PEERS,
                        json!({"limit": limit}),
                        None,
                    )
                    .await
                }
                PeerCommands::Inspect {
                    session_id_prefix,
                    message_limit,
                } => invoke_tool(
                    &cli,
                    berry_tools::names::INSPECT_PEER,
                    json!({"sessionIdPrefix": session_id_prefix, "messageLimit": message_limit}),
                    None,
                )
                .await,
                PeerCommands::Ping {
                    session_id_prefix,
                    message,
                } => {
                    invoke_tool(
                        &cli,
                        berry_tools::names::PING_PEER,
                        json!({"sessionIdPrefix": session_id_prefix, "message": message}),
                        None,
                    )
                    .await
                }
                PeerCommands::Spawn {
                    message,
                    name,
                    agent,
                    model,
                    cwd,
                    machine,
                } => {
                    invoke_tool(
                        &cli,
                        berry_tools::names::SPAWN_PEER,
                        json!({
                            "message": message,
                            "name": name,
                            "agent": agent,
                            "model": model,
                            "cwd": cwd,
                            "machine": machine,
                        }),
                        None,
                    )
                    .await
                }
            }
        }
        Commands::Notify { message, title } => {
            invoke_tool(
                &cli,
                berry_tools::names::NOTIFY,
                json!({"message": message, "title": title}),
                None,
            )
            .await
        }
        Commands::Session { action } => match action {
            SessionCommands::Title { title } => {
                invoke_tool(
                    &cli,
                    berry_tools::names::CHANGE_TITLE,
                    json!({"title": title}),
                    None,
                )
                .await
            }
            SessionCommands::Jobs => {
                invoke_tool(&cli, berry_tools::names::SESSION_JOB, json!({}), None).await
            }
        },
        Commands::Search { query, limit } => {
            invoke_tool(
                &cli,
                berry_tools::names::SESSION_SEARCH,
                json!({"query": query, "limit": limit}),
                None,
            )
            .await
        }
        Commands::Machines => {
            invoke_tool(&cli, berry_tools::names::LIST_MACHINES, json!({}), None).await
        }
        Commands::Goal { action, objective } => {
            invoke_tool(
                &cli,
                berry_tools::names::GOAL,
                json!({"action": action, "objective": objective}),
                None,
            )
            .await
        }
        Commands::Tasks { action } => {
            invoke_tool(
                &cli,
                berry_tools::names::SESSION_TASK,
                json!({"action": action}),
                None,
            )
            .await
        }
        Commands::BotItem {
            action,
            item_id,
            title,
            detail,
            status,
            ask,
            text,
            worker_session_id,
            snooze_until,
            all,
        } => {
            let mut args = json!({"action": action});
            if let Some(item_id) = item_id {
                args["itemId"] = json!(item_id);
            }
            if let Some(title) = title {
                args["title"] = json!(title);
            }
            if let Some(detail) = detail {
                args["detail"] = json!(detail);
            }
            if let Some(status) = status {
                args["status"] = json!(status);
            }
            if let Some(ask) = ask {
                match serde_json::from_str::<Value>(ask) {
                    Ok(parsed) if parsed.is_object() => args["ask"] = parsed,
                    Ok(_) => {
                        emit_json(
                            &json!({
                                "status": "error",
                                "code": "invalid_ask_json",
                                "message": "--ask must be a JSON object",
                            }),
                            cli.pretty,
                        );
                        return ExitCode::from(EXIT_ERR);
                    }
                    Err(err) => {
                        emit_json(
                            &json!({
                                "status": "error",
                                "code": "invalid_ask_json",
                                "message": err.to_string(),
                            }),
                            cli.pretty,
                        );
                        return ExitCode::from(EXIT_ERR);
                    }
                }
            }
            if let Some(text) = text {
                args["text"] = json!(text);
            }
            if let Some(worker_session_id) = worker_session_id {
                args["workerSessionId"] = if worker_session_id.trim().is_empty() {
                    Value::Null
                } else {
                    json!(worker_session_id)
                };
            }
            if let Some(snooze_until) = snooze_until {
                args["snoozeUntil"] = if *snooze_until <= 0 {
                    Value::Null
                } else {
                    json!(*snooze_until)
                };
            }
            if *all {
                args["all"] = json!(true);
            }
            invoke_tool(&cli, berry_tools::names::BOT_ITEM, args, None).await
        }
        Commands::BotTask {
            action,
            task_id,
            text,
            prompts,
            every,
            at,
            start_at,
            max_runs,
        } => {
            let mut args = json!({"action": action});
            if let Some(task_id) = task_id {
                args["taskId"] = json!(task_id);
            }
            if let Some(text) = text {
                args["text"] = json!(text);
            }
            if !prompts.is_empty() {
                args["prompts"] = json!(prompts);
            }
            if let Some(every) = every {
                args["every"] = json!(every);
            }
            if let Some(at) = at {
                args["at"] = json!(at);
            }
            if let Some(start_at) = start_at {
                args["startAt"] = json!(start_at);
            }
            if let Some(max_runs) = max_runs {
                args["maxRuns"] = json!(max_runs);
            }
            invoke_tool(&cli, berry_tools::names::BOT_TASK, args, None).await
        }
        Commands::MachineLocalRead {
            kind,
            kind_flag,
            path,
            session_id_prefix,
            session_id,
            query,
            limit,
            staged,
        } => {
            let Some(kind) = kind.clone().or_else(|| kind_flag.clone()) else {
                emit_json(
                    &json!({
                        "status": "error",
                        "code": "invalid_args",
                        "message": "kind is required: directory, files or git_diff",
                    }),
                    cli.pretty,
                );
                return ExitCode::from(EXIT_ERR);
            };
            let mut args = json!({ "kind": kind });
            if let Some(path) = path {
                args["path"] = json!(path);
            }
            if let Some(session_id_prefix) = session_id_prefix {
                args["sessionIdPrefix"] = json!(session_id_prefix);
            }
            if let Some(query) = query {
                args["query"] = json!(query);
            }
            if let Some(limit) = limit {
                args["limit"] = json!(limit);
            }
            if *staged {
                args["staged"] = json!(true);
            }
            invoke_tool(
                &cli,
                berry_tools::names::MACHINE_LOCAL_READ,
                args,
                session_id.clone(),
            )
            .await
        }
        Commands::Skill { action } => match action {
            SkillCommands::List => {
                invoke_tool(&cli, berry_tools::names::SKILL_LIST, json!({}), None).await
            }
            SkillCommands::Lookup { name } => {
                invoke_tool(
                    &cli,
                    berry_tools::names::SKILL_LOOKUP,
                    json!({"name": name}),
                    None,
                )
                .await
            }
        },
        Commands::Plugin { action } => match action {
            PluginCommands::Explain { files } => run_plugin_explain(files, cli.pretty),
            PluginCommands::Validate { files } => run_plugin_validate(files, cli.pretty),
        },
        Commands::Ask {
            prompt,
            title,
            options,
            multi_select,
        } => {
            let mut args = json!({
                "prompt": prompt,
                "multiSelect": multi_select,
            });
            if let Some(t) = title {
                args["title"] = json!(t);
            }
            if !options.is_empty() {
                args["options"] = json!(options);
            }
            invoke_tool(&cli, berry_tools::names::ASK_USER_QUESTION, args, None).await
        }
        Commands::Send {
            paths,
            mode,
            title,
            caption,
            filename,
            ttl,
            ttl_seconds,
            session,
            no_poster,
        } => {
            let resolved_ttl = match ttl {
                Some(raw) => match send::parse_ttl_spec(raw) {
                    Ok(secs) => Some(secs),
                    Err(msg) => {
                        emit_json(
                            &json!({"status": "error", "code": "invalid_args", "message": msg}),
                            cli.pretty,
                        );
                        return ExitCode::from(EXIT_ERR);
                    }
                },
                None => *ttl_seconds,
            };
            send::run_send(
                &cli,
                send::SendOptions {
                    paths: paths.clone(),
                    mode: mode.clone(),
                    title: title.clone(),
                    caption: caption.clone(),
                    filename: filename.clone(),
                    ttl_seconds: resolved_ttl,
                    session_id: session.clone(),
                    no_poster: *no_poster,
                },
            )
            .await
        }
        Commands::DisplayImage {
            path,
            title,
            session,
        } => {
            send::run_send(
                &cli,
                send::SendOptions {
                    paths: vec![path.clone()],
                    mode: "inline".to_string(),
                    title: title.clone(),
                    caption: None,
                    filename: None,
                    ttl_seconds: None,
                    session_id: session.clone(),
                    no_poster: false,
                },
            )
            .await
        }
        Commands::SendFile {
            path,
            title,
            caption,
            filename,
            ttl_seconds,
            mode,
            session,
        } => {
            send::run_send(
                &cli,
                send::SendOptions {
                    paths: vec![path.clone()],
                    mode: mode.clone(),
                    title: title.clone(),
                    caption: caption.clone(),
                    filename: filename.clone(),
                    ttl_seconds: *ttl_seconds,
                    session_id: session.clone(),
                    no_poster: false,
                },
            )
            .await
        }
        Commands::File { action } => match action {
            FileCommands::Put {
                path,
                filename,
                title,
                ttl_seconds,
            } => {
                let mut args = json!({ "path": path });
                if let Some(f) = filename {
                    args["filename"] = json!(f);
                }
                if let Some(t) = title {
                    args["title"] = json!(t);
                }
                if let Some(ttl) = ttl_seconds {
                    args["ttlSeconds"] = json!(ttl);
                }
                invoke_tool(&cli, berry_tools::names::FILE_PUT, args, None).await
            }
            FileCommands::Get { file_id, out } => {
                let mut args = json!({ "fileId": file_id });
                if let Some(o) = out {
                    args["out"] = json!(o);
                }
                invoke_tool(&cli, berry_tools::names::FILE_GET, args, None).await
            }
            FileCommands::Ls {
                session_id,
                purpose,
                limit,
            } => {
                let mut args = json!({});
                if let Some(s) = session_id {
                    args["sessionId"] = json!(s);
                }
                if let Some(p) = purpose {
                    args["purpose"] = json!(p);
                }
                if let Some(l) = limit {
                    args["limit"] = json!(l);
                }
                invoke_tool(&cli, berry_tools::names::FILE_LS, args, None).await
            }
        },
        Commands::Find { query, limit } => {
            invoke_tool(
                &cli,
                berry_tools::names::SEARCH_FILES,
                json!({"query": query, "limit": limit}),
                None,
            )
            .await
        }
        Commands::Grep { query, limit } => {
            invoke_tool(
                &cli,
                berry_tools::names::SEARCH_CONTENT,
                json!({"query": query, "limit": limit}),
                None,
            )
            .await
        }
    };
    ExitCode::from(code)
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn exit_codes_distinguish_ok_pending_approval_and_forbidden() {
        assert_eq!(
            map_tool_status_to_exit(200, &json!({"status": "ok"})),
            EXIT_OK
        );
        assert_eq!(
            map_tool_status_to_exit(202, &json!({"status": "pending_approval"})),
            EXIT_PENDING_APPROVAL
        );
        assert_eq!(
            map_tool_status_to_exit(403, &json!({"error": {"code": "permission_denied"}})),
            EXIT_PERMISSION_DENIED
        );
        assert_eq!(map_tool_status_to_exit(500, &json!({})), EXIT_ERR);
    }

    #[test]
    fn cli_parses_peer_spawn_and_call_subcommands() {
        let parsed = Cli::try_parse_from([
            "berry",
            "--hub",
            "http://127.0.0.1:8787",
            "--token",
            "tok",
            "peer",
            "spawn",
            "run tests",
            "--agent",
            "claude",
        ])
        .unwrap();
        assert!(matches!(
            parsed.command,
            Commands::Peer {
                action: PeerCommands::Spawn { .. }
            }
        ));
    }

    #[test]
    fn cli_parses_search_machines_goal_tasks_skill_and_plugin_validate() {
        assert!(matches!(
            Cli::try_parse_from(["berry", "search", "redis", "--limit", "5"])
                .unwrap()
                .command,
            Commands::Search { limit: Some(5), .. }
        ));
        assert!(matches!(
            Cli::try_parse_from(["berry", "machines"]).unwrap().command,
            Commands::Machines
        ));
        assert!(matches!(
            Cli::try_parse_from(["berry", berry_tools::names::GOAL, "--action", "get"])
                .unwrap()
                .command,
            Commands::Goal { .. }
        ));
        assert!(matches!(
            Cli::try_parse_from(["berry", "tasks"]).unwrap().command,
            Commands::Tasks { .. }
        ));
        assert!(matches!(
            Cli::try_parse_from(["berry", "skill", "lookup", "berry-notify-channel"])
                .unwrap()
                .command,
            Commands::Skill {
                action: SkillCommands::Lookup { .. }
            }
        ));
        assert!(matches!(
            Cli::try_parse_from(["berry", "plugin", "validate", "a.json"])
                .unwrap()
                .command,
            Commands::Plugin {
                action: PluginCommands::Validate { .. }
            }
        ));
        assert!(matches!(
            Cli::try_parse_from([
                "berry", "ask", "Proceed?", "--option", "Yes", "--option", "No"
            ])
            .unwrap()
            .command,
            Commands::Ask { .. }
        ));
        assert!(matches!(
            Cli::try_parse_from([
                "berry",
                "display-image",
                "/tmp/chart.png",
                "--title",
                "Perf"
            ])
            .unwrap()
            .command,
            Commands::DisplayImage { .. }
        ));
        assert!(matches!(
            Cli::try_parse_from(["berry", "find", "Cargo.toml", "--limit", "10"])
                .unwrap()
                .command,
            Commands::Find {
                limit: Some(10),
                ..
            }
        ));
        assert!(matches!(
            Cli::try_parse_from(["berry", "grep", "BERRY_TOOL_SOCK", "--limit", "20"])
                .unwrap()
                .command,
            Commands::Grep {
                limit: Some(20),
                ..
            }
        ));
    }

    #[test]
    fn cli_parses_bot_item_bot_task_and_machine_local_read_shortcuts() {
        for bot_item in ["bot-item", "bot_item"] {
            let parsed = Cli::try_parse_from([
                "berry",
                bot_item,
                "--action",
                "add",
                "--title",
                "Ship report",
                "--status",
                "working",
                "--detail",
                "PDF by Friday",
            ])
            .unwrap();
            let Commands::BotItem {
                action,
                title,
                status,
                ..
            } = parsed.command
            else {
                panic!("expected bot-item");
            };
            assert_eq!(action, "add");
            assert_eq!(title.as_deref(), Some("Ship report"));
            assert_eq!(status.as_deref(), Some("working"));
        }
        let ask = Cli::try_parse_from([
            "berry",
            "bot-item",
            "--action",
            "ask",
            "--item-id",
            "#1",
            "--ask",
            r#"{"question":"Ship?","options":["Yes","No"]}"#,
        ])
        .unwrap();
        assert!(matches!(
            ask.command,
            Commands::BotItem {
                item_id: Some(_),
                ask: Some(_),
                ..
            }
        ));

        for bot_task in ["bot-task", "bot_task"] {
            let parsed = Cli::try_parse_from([
                "berry",
                bot_task,
                "--action",
                "add",
                "--every",
                "90m",
                "--text",
                "check the queue",
                "--max-runs",
                "3",
            ])
            .unwrap();
            let Commands::BotTask {
                action,
                every,
                max_runs,
                ..
            } = parsed.command
            else {
                panic!("expected bot-task");
            };
            assert_eq!(action, "add");
            assert_eq!(every.as_deref(), Some("90m"));
            assert_eq!(max_runs, Some(3));
        }

        for local_read in ["machine-local-read", "machine_local_read", "local-read"] {
            let parsed = Cli::try_parse_from([
                "berry",
                local_read,
                "directory",
                "--path",
                "/tmp/project",
                "--session",
                "sess-1",
            ])
            .unwrap();
            let Commands::MachineLocalRead {
                kind,
                path,
                session_id_prefix,
                session_id,
                staged,
                ..
            } = parsed.command
            else {
                panic!("expected machine-local-read");
            };
            assert_eq!(kind.as_deref(), Some("directory"));
            assert_eq!(path.as_deref(), Some("/tmp/project"));
            assert_eq!(session_id_prefix.as_deref(), Some("sess-1"));
            assert!(session_id.is_none());
            assert!(!staged);
        }
        let with_flag = Cli::try_parse_from([
            "berry",
            "machine_local_read",
            "--kind",
            "git_diff",
            "--path",
            "src/lib.rs",
            "--staged",
        ])
        .unwrap();
        assert!(matches!(
            with_flag.command,
            Commands::MachineLocalRead {
                kind: None,
                kind_flag: Some(_),
                staged: true,
                ..
            }
        ));

        let help = Cli::command().render_help().to_string();
        for expected in ["bot-item", "bot-task", "machine-local-read"] {
            assert!(
                help.contains(expected),
                "missing {expected} in help:\n{help}"
            );
        }
        let bot_item_help = Cli::command()
            .find_subcommand_mut("bot-item")
            .expect("bot-item subcommand")
            .render_long_help()
            .to_string();
        assert!(bot_item_help.contains("bot_item"), "{bot_item_help}");
        let local_help = Cli::command()
            .find_subcommand_mut("machine-local-read")
            .expect("machine-local-read subcommand")
            .render_long_help()
            .to_string();
        assert!(local_help.contains("machine_local_read"), "{local_help}");
    }

    #[test]
    fn every_cli_tool_shortcut_names_a_berry_tools_catalog_entry() {
        for name in [
            berry_tools::names::CHANGE_TITLE,
            berry_tools::names::NOTIFY,
            berry_tools::names::LIST_PEERS,
            berry_tools::names::INSPECT_PEER,
            berry_tools::names::PING_PEER,
            berry_tools::names::SPAWN_PEER,
            berry_tools::names::SESSION_JOB,
            berry_tools::names::SESSION_TASK,
            berry_tools::names::BOT_ITEM,
            berry_tools::names::BOT_TASK,
            berry_tools::names::MACHINE_LOCAL_READ,
            berry_tools::names::LIST_MACHINES,
            berry_tools::names::SESSION_SEARCH,
            berry_tools::names::GOAL,
            berry_tools::names::SKILL_LOOKUP,
            berry_tools::names::SKILL_LIST,
            berry_tools::names::DISPLAY_IMAGE,
            berry_tools::names::ASK_USER_QUESTION,
            berry_tools::names::SEND_FILE,
            berry_tools::names::FILE_PUT,
            berry_tools::names::FILE_GET,
            berry_tools::names::FILE_LS,
            berry_tools::names::SEARCH_FILES,
            berry_tools::names::SEARCH_CONTENT,
            berry_tools::names::LOCAL_PING,
        ] {
            assert!(
                berry_tools::lookup_tool(name).is_some(),
                "CLI shortcut references unregistered tool {name}"
            );
        }
    }

    #[test]
    fn cli_parses_send_multi_file_and_aliases() {
        let parsed = Cli::try_parse_from([
            "berry-bot",
            "send",
            "a.mp4",
            "b.png",
            "--as",
            "inline",
            "--title",
            "Demo",
            "--caption",
            "60fps",
            "--ttl",
            "7d",
            "--session",
            "sess_1",
            "--no-poster",
        ])
        .expect("parse berry-bot send");
        match parsed.command {
            Commands::Send {
                paths,
                mode,
                title,
                caption,
                ttl,
                session,
                no_poster,
                ..
            } => {
                assert_eq!(paths, vec!["a.mp4", "b.png"]);
                assert_eq!(mode, "inline");
                assert_eq!(title.as_deref(), Some("Demo"));
                assert_eq!(caption.as_deref(), Some("60fps"));
                assert_eq!(ttl.as_deref(), Some("7d"));
                assert_eq!(session.as_deref(), Some("sess_1"));
                assert!(no_poster);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let stdin_cmd = Cli::try_parse_from(["berry-bot", "send", "-", "--filename", "report.md"])
            .expect("parse stdin send");
        assert!(matches!(stdin_cmd.command, Commands::Send { .. }));

        let img_cmd =
            Cli::try_parse_from(["berry-bot", "display-image", "shot.png", "--session", "s1"])
                .expect("parse display-image");
        assert!(matches!(img_cmd.command, Commands::DisplayImage { .. }));
    }
}
